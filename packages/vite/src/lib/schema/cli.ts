import { readFile } from "node:fs/promises"
import path from "node:path"
import { parseArgs, parseEnv } from "node:util"

const help = `Usage: storyloco schema <generate|migrate|check|push> [options]

generate writes the space's component types, for a site Vite doesn't build (a Next site, say);
the Vite plugin writes them itself. From the schema in code where there is one, the space otherwise.
check validates the local schema offline; check --remote also fails on space drift.
push sends the local schema to the space (try --dry-run first).

Export a Storyblok space's GUI models into schema files. Does not change the space.

  --space <id>       Defaults to STORYBLOK_SPACE_ID
  --entry <file>     Defaults to src/schema.ts (auto-detected by schema()), or schema.ts beside app
  --out <file>       Where generate writes; defaults to components.schema.ts in src/lib or lib
  --kit <kit>        svelte or react: where generate's types register; by the project's dependencies
  --watch            Keep generating: as the schema's files change, or each minute from the space
  --out-dir <dir>    Defaults to the entry path without .ts
  --region <region> Storyblok region (defaults to eu when using an environment token)
  --remote          Compare with the space as well (check); read the space, not the code (generate)
  --dry-run         Show what push would change without changing it
  --delete          Also delete the space's components in the schema's scope that it no longer
                    defines (push only; needs \`export const scope\` in the entry)
  --help            Show this help

Reads .env, .env.local, then the shell environment. Use STORYBLOK_PERSONAL_ACCESS_TOKEN
or an existing Storyblok CLI login. Existing schema files are never overwritten.
Migration and remote checks download the pinned Storyblok CLI through bunx
(or npx when Bun is unavailable).`

export async function main(args: string[]) {
	const { values, positionals } = parseArgs({
		args,
		allowPositionals: true,
		options: {
			remote: { type: "boolean" },
			"dry-run": { type: "boolean" },
			delete: { type: "boolean" },
			space: { type: "string" },
			entry: { type: "string" },
			"out-dir": { type: "string" },
			out: { type: "string" },
			kit: { type: "string" },
			watch: { type: "boolean" },
			region: { type: "string" },
			help: { type: "boolean", short: "h" },
		},
	})
	if (values.help || args.length === 0) {
		console.log(help)
		return
	}
	if (
		!["schema generate", "schema migrate", "schema check", "schema push"].includes(
			positionals.join(" ")
		)
	)
		throw new Error(help)

	const env: NodeJS.ProcessEnv = {}
	for (const file of [".env", ".env.local"]) {
		try {
			Object.assign(env, parseEnv(await readFile(path.resolve(file), "utf8")))
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error
		}
	}

	Object.assign(env, process.env)

	if (positionals[1] === "generate") {
		if (values.kit && !["svelte", "react"].includes(values.kit))
			throw new Error("--kit is svelte or react")
		const { generate } = await import("./write.js")
		const run = () =>
			generate({
				// `--remote`: the space's own, whatever's defined in code
				entry: values.remote ? false : values.entry,
				out: values.out,
				kit: values.kit ? (values.kit === "react" ? "storyloco/react" : "storyloco") : undefined,
				space: values.space,
				region: values.region,
				env,
			})
		const said = (result: Awaited<ReturnType<typeof run>>) =>
			result.changed &&
			console.log(
				`Storyblok component types generated to ${result.output}: ${result.count} blocks.`
			)
		const first = await run()
		if (!first.changed) console.log(`Storyblok component types are up to date at ${first.output}.`)
		said(first)
		if (!values.watch) return

		const again = () =>
			run().then(said, (error: unknown) =>
				console.error(error instanceof Error ? error.message : String(error))
			)
		if (!first.entry) {
			console.log("Regenerating from the space every minute.")
			setInterval(again, 60_000)
			return
		}
		// a schema in code changes when its files do
		const { watch } = await import("node:fs")
		let pending: ReturnType<typeof setTimeout> | undefined
		let watched = new Map<string, ReturnType<typeof watch>>()
		const follow = (files: Array<string>) => {
			const next = new Map<string, ReturnType<typeof watch>>()
			for (const file of files) {
				const kept = watched.get(file)
				watched.delete(file)
				try {
					next.set(file, kept ?? watch(file, changed))
				} catch {
					// gone since it was read: the next run says so
				}
			}
			for (const gone of watched.values()) gone.close()
			watched = next
		}
		/** The files last read from, to go on watching when a run fails: a schema half typed, say */
		let files = first.files
		const changed = () => {
			clearTimeout(pending)
			pending = setTimeout(async () => {
				const result = await run().catch((error: unknown) => {
					console.error(error instanceof Error ? error.message : String(error))
					return null
				})
				if (result) {
					said(result)
					files = result.files
				}
				// an editor that saves by renaming a new file over the old one leaves the watch on the old,
				// whether or not what it saved could be read: the save that mends it has to be heard too
				for (const watcher of watched.values()) watcher.close()
				watched = new Map()
				follow(files)
			}, 100)
		}
		follow(files)
		console.log(`Regenerating as ${first.entry} changes.`)
		return
	}

	// loaded as they're asked for: these read a schema in code, which takes Vite
	const { check_schema, push_schema } = await import("./check.js")
	const { migrate } = await import("./migrate.js")

	if (positionals[1] === "check") {
		const count = await check_schema({
			entry: values.entry,
			remote: values.remote,
			space: values.space,
			region: values.region,
			env,
		})
		console.log(`Schema valid: ${count} blocks${values.remote ? "; space matches" : ""}.`)
		return
	}

	if (positionals[1] === "push") {
		const count = await push_schema({
			entry: values.entry,
			dry_run: values["dry-run"],
			delete: values.delete,
			space: values.space,
			region: values.region,
			env,
		})
		console.log(
			`Schema ${values["dry-run"] ? "checked against" : "pushed to"} the space: ${count} blocks.`
		)
		return
	}

	const space = values.space ?? env.STORYBLOK_SPACE_ID
	if (!space) throw new Error("Set STORYBLOK_SPACE_ID or pass --space <id>.")

	const result = await migrate({
		space,
		entry: values.entry,
		out_dir: values["out-dir"],
		region: values.region,
		env,
	})

	console.log(`Schema exported to ${result.entry} with supporting files in ${result.out_dir}.`)
	console.log(
		"Review the generated files, including any custom field placeholders, then restart Vite to generate types (or run storyloco schema generate)."
	)
}
