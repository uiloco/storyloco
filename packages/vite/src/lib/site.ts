/*
 * What a site is, whatever it's built in: where moxy is, its environment, and whether it's staging.
 * `settings.ts` reads SvelteKit's own settings on top of this; Next's are the environment's
 */

/** Where sign-in, the editor's operations and a space's Storyblok grant live */
export const MOXY = "https://moxy.uilo.co"

export const env = (name: string) =>
	(globalThis as { process?: { env: Record<string, string | undefined> } }).process?.env[name]

/** The token a site reads content with, by the names an environment may give it */
export const env_token = () =>
	env("STORYBLOK_ACCESS_TOKEN") ||
	// spelled out, so a bundler that only inlines public settings it can see finds them
	(typeof process !== "undefined"
		? process.env.NEXT_PUBLIC_STORYBLOK_ACCESS_TOKEN || process.env.NEXT_PUBLIC_STORYBLOK_TOKEN
		: undefined) ||
	env("PUBLIC_STORYBLOK_ACCESS_TOKEN") ||
	env("PUBLIC_STORYBLOK_TOKEN")

/**
 * Whether this is a site's staging rather than its live site, where anyone may look at its drafts:
 * localhost, a Vercel preview deployment, or a `next.` or `staging.` subdomain. `STORYLOCO_STAGING`
 * (`true` or `false`) says so either way, for a staging site that's none of those
 */
export async function staging_of(
	url: URL,
	setting: (name: string) => Promise<string | undefined> | string | undefined
) {
	const said = await setting("STORYLOCO_STAGING")
	if (said) return said === "true" || said === "1"
	const host = url.hostname
	return (
		host === "localhost" ||
		host === "127.0.0.1" ||
		host.endsWith(".localhost") ||
		/^(next|staging)\./.test(host) ||
		(await setting("VERCEL_ENV")) === "preview"
	)
}
