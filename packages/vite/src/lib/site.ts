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

/** A Railway environment that's a site's staging, by its name: `staging`, `preview`, or one made for a pull request */
const RAILWAY = /^(staging|preview)$|(^|-)pr-\d+$/i

/**
 * The branches a live site is built from. Cloudflare says which branch a build is of and not
 * whether it's the production one, so a branch by any of these names is taken for it: a site's
 * drafts are never shown to everyone for the name its main branch happens to have
 */
const PRODUCTION = /^(main|master|production|prod|live|release|trunk)$/i

/**
 * Whether a deployment is a site's staging, by what its host says of the deployment itself:
 * a Vercel preview, a Netlify deploy preview or branch deploy, a Railway environment named for
 * staging, or a Cloudflare build of a branch that isn't a production one by its name (`main`,
 * `master`, `production` and the like). Undefined where no host says anything, which is a live
 * site's answer too.
 *
 * Never by the request: a hostname is whatever a visitor's request claims it is.
 */
export function deployment(get: (name: string) => string | undefined): boolean | undefined {
	const vercel = get("VERCEL_ENV")
	if (vercel) return vercel === "preview"
	const netlify = get("CONTEXT")
	if (get("NETLIFY") && netlify) return netlify === "deploy-preview" || netlify === "branch-deploy"
	const railway = get("RAILWAY_ENVIRONMENT_NAME")
	if (railway) return RAILWAY.test(railway)
	// Cloudflare says which branch only as a site is built: `storyloco/next/config` keeps the answer
	const branch = get("CF_PAGES_BRANCH") ?? get("WORKERS_CI_BRANCH")
	if (branch) return !PRODUCTION.test(branch)
	return undefined
}

/**
 * Whether a site Next serves is its staging, where anyone may look at its drafts: by its
 * deployment (see `deployment`), as it runs or as `storyloco/next/config` found it when the site
 * was built. `STORYLOCO_STAGING` (`true` or `false`) says so either way; with nothing said, it's
 * the live site.
 */
export function staging_deployed(): boolean {
	const said = env("STORYLOCO_STAGING")
	if (said) return said === "true" || said === "1"
	return (
		deployment(env) ??
		// spelled out, for the bundler to put in what the build found
		(typeof process !== "undefined" && process.env.STORYLOCO_DEPLOYMENT === "staging")
	)
}
