/**
 * The editor app as built, checked for what a bundler can drop without a word.
 *
 * `editor/client.ts` is what has the app's Svelte runtime draw again when the editor's state
 * changes, and nothing imports anything of its own: only what it passes on from `state.ts`. A
 * bundler told the module has no side effects leaves it out, and the app still loads, opens and
 * saves, but nothing it shows follows the state: the settings never open from the bar, say.
 */
import { readdirSync, readFileSync } from "node:fs"
import { join } from "node:path"

const dir = join(import.meta.dir, "..", "dist-editor")
const built = readdirSync(dir)
	.filter((file) => file.endsWith(".js"))
	.map((file) => readFileSync(join(dir, file), "utf8"))
	.join("\n")

// the adapter's own words, which only `client.ts` says with a subscriber for each
if (!/watch_edited:\s*[\w$.]+\(/.test(built)) {
	console.error(
		"dist-editor: the editor app doesn't adapt its state to Svelte (editor/client.ts was left out), so nothing it shows would follow the editor's state. Is it still listed in package.json's sideEffects?"
	)
	process.exit(1)
}
console.log("dist-editor: the editor app adapts its state to Svelte")
