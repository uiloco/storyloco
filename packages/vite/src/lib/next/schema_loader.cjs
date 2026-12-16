// The loader `storyloco/next/config` gives Turbopack and webpack, which load one as CommonJS:
// a block's file without its `schema`, as `schema_strip.js` has it

/**
 * @this {{ async(): (error: unknown, source?: string) => void, resourcePath: string, rootContext?: string }}
 * @param {string} source
 */
module.exports = function schema_loader(source) {
	const done = this.async()
	import("./schema_strip.js")
		.then(({ stripped }) => stripped(source, this.resourcePath, this.rootContext))
		.then((out) => done(null, out), done)
}
