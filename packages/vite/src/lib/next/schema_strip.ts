import { may_hold_schema, strip_component_schema } from "../schema/strip.js"
import { component_parser } from "../schema/vite.js"

/*
 * What `storyloco/next/config` has the bundler run a block's file through: the component without
 * its `schema`. A schema is for the CLI and the types, read from the file itself; left in, it would
 * take the schema builders, and the validation behind them, to every visitor of a Client Component
 */

/** A component's source as the site is built from it: whole, unless it holds a block's schema */
export async function stripped(source: string, file: string): Promise<string> {
	if (!may_hold_schema(source)) return source
	try {
		return strip_component_schema(source, component_parser(file)) ?? source
	} catch {
		// a file that doesn't parse is Next's to report, with the place in it
		return source
	}
}
