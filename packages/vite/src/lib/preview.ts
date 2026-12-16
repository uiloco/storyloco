/*
 * A Storyblok preview, as any site checks one: the visual editor's signed link, the session it
 * starts on a cookie, and staging's, which anyone may ask for. SvelteKit's `version` hook and
 * Next's proxy both decide through here; neither's request is known to it
 */

/** Keeps a Storyblok preview going past its first page; kept in step with `middleware.ts` */
export const PREVIEW_COOKIE = "storyblok_preview"

/** How long the visual editor's signature is good for, as Storyblok checks it */
export const LINK_TTL = 60 * 60

/** How long a preview it started lasts without a request: a working day, so an editor left open over lunch still shows drafts */
export const SESSION_TTL = 12 * 60 * 60

/** What a session staging started is signed for, in place of the space the visual editor's is */
export const STAGING = "staging"

/** Development asked for what's live rather than its drafts */
export const DEV_PUBLISHED = "storyloco_published"

/**
 * How a preview's drafts came: the visual editor's signed link (or the session it started), or
 * staging's, which anyone may ask for. Unset for an editor, a guest, development, or the
 * published site
 */
export type Preview = "signed" | "staging"

const now = () => Math.floor(Date.now() / 1000)

async function sha1(text: string) {
	const hash = await crypto.subtle.digest("SHA-1", new TextEncoder().encode(text))
	return Array.from(new Uint8Array(hash), (byte) => byte.toString(16).padStart(2, "0")).join("")
}

/** `space:timestamp:signature`, signed as Storyblok signs a preview: SHA-1 of `space:token:timestamp` */
export const sign = async (space: string, timestamp: number, token: string) =>
	`${space}:${timestamp}:${await sha1(`${space}:${token}:${timestamp}`)}`

/**
 * Whether a `sign`ed value is the token's, and under `ttl` old. No lower bound, as in Storyblok's own
 * check: a server clock a little behind Storyblok's sees a fresh link as from the future.
 */
export async function signed(value: string | null | undefined, token: string, ttl: number) {
	const [space, timestamp] = value?.split(":") ?? []
	return (
		!!space &&
		now() - Number(timestamp) < ttl &&
		value === (await sign(space, Number(timestamp), token))
	)
}

/** What a request says about a preview, and what to do with its cookie */
export type Previewed = {
	/** How the drafts came, when the request is a preview */
	preview?: Preview
	/** The cookie's new value, renewed for another session's length, when the request is a preview */
	renewed?: string
	/** The cookie it carried is no preview's, or `?_storyblok=off` ended it: drop it */
	dropped: boolean
	/** `?_storyblok=off` was asked */
	off: boolean
}

/**
 * Whether a request is a preview, by its query and the cookie it carries.
 *
 * A preview is only one the visual editor signed: Storyblok adds `_storyblok_tk[space_id]`,
 * `[timestamp]` and `[token]` to the URL, the token a SHA-1 of `space:preview token:timestamp`
 * that's good for an hour. A bare `?_storyblok` shows the published site, except on staging, where
 * anyone may look at the drafts: there it starts the same session. `?_storyblok=off` ends one.
 *
 * `token` and `staging` are only asked when there's something to check, which on most requests
 * there isn't.
 */
export async function previewed({
	query,
	kept,
	token: token_of,
	staging,
}: {
	query: URLSearchParams
	/** The preview cookie the request carries */
	kept: string | undefined
	/** The preview token the space this request shows was signed with */
	token: () => string | undefined | Promise<string | undefined>
	/** Whether the request is for a staging site */
	staging: () => boolean | Promise<boolean>
}): Promise<Previewed> {
	const tk = (key: string) => query.get(`_storyblok_tk[${key}]`)
	const given = query.has("_storyblok_tk[token]")
		? `${tk("space_id")}:${tk("timestamp")}:${tk("token")}`
		: undefined

	const off = query.get("_storyblok") === "off"
	// staging takes a bare `?_storyblok` as asking for drafts; only staging honours a session it started
	const staged = (query.has("_storyblok") || kept?.startsWith(`${STAGING}:`)) && (await staging())
	// the editor's signature first, then the session it started; nothing to check on most requests
	const token = (given || kept || staged) && !off ? await token_of() : undefined
	let valid: string | undefined
	if (token)
		for (const [value, ttl] of [
			[given, LINK_TTL],
			[kept, SESSION_TTL],
		] as const)
			if (
				(value !== kept || !value?.startsWith(`${STAGING}:`) || staged) &&
				(await signed(value, token, ttl))
			) {
				valid = value
				break
			}
	if (!valid && token && staged && query.has("_storyblok"))
		valid = await sign(STAGING, now(), token)

	if (!valid || !token) return { dropped: !!kept, off }
	return {
		preview: valid.startsWith(`${STAGING}:`) ? "staging" : "signed",
		// renewed on each request
		renewed: await sign(valid.split(":")[0], now(), token),
		dropped: false,
		off,
	}
}

/** The preview cookie: SameSite=None, so it lasts inside the visual editor's cross-site frame */
export const PREVIEW_COOKIE_OPTIONS = {
	path: "/",
	sameSite: "none",
	secure: true,
	httpOnly: true,
	maxAge: SESSION_TTL,
} as const
