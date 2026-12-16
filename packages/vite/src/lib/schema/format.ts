/**
 * Formats generated code as a nicety, not a necessity. Prefers oxfmt if it's
 * installed, falls back to prettier if that happens to be around, and otherwise
 * leaves the code untouched. Never throws — formatting is entirely optional and
 * these tools are intentionally not hard dependencies.
 */
export async function format_code(filename: string, content: string): Promise<string> {
	try {
		const oxfmt = await import("oxfmt")
		const { code } = await oxfmt.format(filename, content)
		return code
	} catch {
		/* oxfmt not available — try the next option */
	}

	try {
		const specifier = "prettier"
		const prettier = await import(specifier)
		return await prettier.format(content, { filepath: filename })
	} catch {
		/* prettier not available either — leave the code as-is */
	}

	return content
}
