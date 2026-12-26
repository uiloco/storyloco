/*
 * A server's published answers, kept in its memory for as long as the content stays as it is.
 *
 * Most of what a page reads is what every page reads: the layout, its menus, the blocks they
 * share. Asked for each time, each is a trip over the network, and those a block nests wait on
 * one another. Kept here they take none. An answer is only ever given for the content version
 * it was read at, which a server looks up every `RECHECK` (`recheck.ts`), so a publish shows as
 * soon as it would have if every read had gone out.
 *
 * It stands in for the SDK's `fetch`, so an answer is parsed afresh for each reader: a page that
 * changes what it was given changes only its own.
 */

/** The version of the content a read cache (`packages/reads`) answered at, or 0 when it can't say */
export const AT = "x-storyloco-version"
/** Said by a read cache on everything it answers */
export const SAID = "x-storyloco-reads"

/** How much is kept, in characters: a Worker has 128MB for everything */
const MOST = 24_000_000

/** How long an answer is kept, in milliseconds, whatever the version: what goes wrong is over by then */
const FOR = 60 * 60 * 1000

type Kept = { body: string; headers: Array<[string, string]>; stored: number; size: number }
type Fetch = (input: string | URL | Request, init?: RequestInit) => Promise<Response>

/** What keeping an answer takes beside its text, about: small ones would otherwise count for nothing */
const EACH = 200

/** `data` with the version it's to be taken for, as the SDK goes by the one an answer names */
function given({ body, headers }: Pick<Kept, "body" | "headers">, version: number) {
	const answer = new Response(body, { status: 200, headers })
	answer.json = async () => {
		const data = JSON.parse(body)
		if (data && typeof data === "object" && "cv" in data) {
			if (version) data.cv = version
			else delete data.cv
		}
		return data
	}
	return answer
}

export function remembering(
	ask: Fetch = (input, init) => fetch(input, init),
	{
		most = MOST,
		now = () => Date.now(),
		current = () => Infinity,
	}: {
		most?: number
		now?: () => number
		/** The version the client reads at now: one newer than that was put on a read by its caller */
		current?: () => number | undefined
	} = {}
): typeof fetch {
	/** The newest version heard of. What's kept is all of it, and goes when there's a newer one */
	let at = 0
	let mine: string | null = null
	let size = 0
	const kept = new Map<string, Kept>()

	const forget = (key: string) => {
		size -= kept.get(key)?.size ?? 0
		kept.delete(key)
	}
	const heard = (version: number) => {
		if (!(version > at)) return
		at = version
		kept.clear()
		size = 0
	}

	const remembered: Fetch = async (input, init) => {
		const url = new URL(input instanceof Request ? input.url : input)
		const { searchParams: params } = url
		const token = params.get("token")
		if (
			(init?.method ?? "GET").toUpperCase() !== "GET" ||
			input instanceof Request ||
			!token ||
			params.get("version") !== "published" ||
			params.has("from_release") ||
			// what a visitor typed: there's no end of them
			params.has("search_term") ||
			// a server asking what the version is, which nothing kept can say
			params.has("at") ||
			// the last asked, so only a read that could be kept says whose content this is
			(mine ??= token) !== token
		)
			return ask(input, init)

		const asked = Number(params.get("cv")) || 0
		// a version of the caller's own, the time say, isn't one the content has been at: taken for
		// one, it would be newer than every version to come, and nothing would be kept again
		if (asked > (current() ?? 0)) return ask(input, init)
		heard(asked)
		params.delete("cv")
		params.sort()
		const key = url.href

		// a read at an older version than is known of was sent before that was, and isn't answered
		// from here; nor is one sent without, which is how a server asks what the version is
		if (asked && asked === at) {
			const had = kept.get(key)
			if (had && now() - had.stored < FOR) {
				// the last to go, when there's no more room
				kept.delete(key)
				kept.set(key, had)
				return given(had, at)
			}
			if (had) forget(key)
		}

		const answer = await ask(input, init)
		if (answer.status !== 200) return answer
		const body = await answer.text()
		// the body is whole and unpacked now, whatever these said of it on its way
		const headers = [...answer.headers].filter(
			([name]) => !/^(content-encoding|content-length|transfer-encoding)$/.test(name)
		)

		let version: number
		if (answer.headers.has(SAID)) version = Number(answer.headers.get(AT)) || 0
		else {
			// Storyblok's own: it says in the answer, but for a few that don't, asked for at one
			const said = Number((JSON.parse(body) as { cv?: unknown } | null)?.cv)
			version = said > 0 ? said : asked
		}
		heard(version)

		// all of it: a visitor can ask for any number of lists with nothing in them, whose addresses
		// are longer than their answers
		const takes =
			EACH +
			key.length +
			body.length +
			headers.reduce((sum, [a, b]) => sum + a.length + b.length, 0)
		if (version && version === at && takes <= most) {
			forget(key)
			kept.set(key, { body, headers, stored: now(), size: takes })
			size += takes
			for (const oldest of kept.keys()) {
				if (size <= most) break
				forget(oldest)
			}
		}
		// never back to a version older than one heard of, which a kept answer may well name. A read
		// sent to learn the version, answered by what can't say it, says none: the one heard of may
		// be from before a publish, and would be shared as the current one
		return given({ body, headers }, asked || version ? at : 0)
	}
	return remembered as typeof fetch
}
