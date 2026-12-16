import { discover } from "./discover.js"
import { aliases, find_entry } from "./entry.js"
import { load_local } from "./local.js"

/**
 * A project's schema in code, however it keeps it: the entry that lists its blocks (`schema.ts`),
 * or with none, the blocks defined beside their components. Null when it has neither, or when
 * `entry` is `false`, and its schema is the space's own.
 */
export async function load_project(
	root: string,
	entry?: string | false,
	on_file?: (file: string, watch?: boolean) => void
) {
	const alias = await aliases(root)
	const listed = await find_entry(root, entry)
	if (listed)
		return {
			entry: listed,
			colocated: undefined,
			local: await load_local(listed, on_file, alias, { root }),
		}
	if (entry !== undefined) return null
	const colocated = await discover(root)
	if (!colocated.length) return null
	return {
		entry: undefined,
		colocated,
		local: await load_local(`${root}'s blocks`, on_file, alias, { root, colocated }),
	}
}
