import { may_hold_schema, strip_component_schema } from "../schema/strip.js"
import { component_parser, vite_of } from "../schema/vite.js"

/*
 * What `storyloco/next/config` has the bundler run a block's file through: the component without
 * its `schema`. A schema is for the CLI and the types, read from the file itself; left in, it would
 * take the schema builders, and the validation behind them, to every visitor of a Client Component
 */

let vite: ReturnType<typeof vite_of> | undefined

/** A component's source as the site is built from it: whole, unless it holds a block's schema */
export async function stripped(source: string, file: string, root?: string): Promise<string> {
	if (!may_hold_schema(source)) return source
	const parse = component_parser(await (vite ??= vite_of(root)), file)
	return strip_component_schema(source, parse) ?? source
}
