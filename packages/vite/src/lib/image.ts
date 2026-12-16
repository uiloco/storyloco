import type { HTMLImgAttributes } from "svelte/elements"
import { has_focus, has_image, image_parts, type Asset, type Options } from "./image_parts.js"

export type { Asset }

function attrs(asset?: Asset, attrs: HTMLImgAttributes = {}, options: Options = { quality: 85 }) {
	// Storyblok assets are optional and their filename is nullable, so an empty
	// asset reaches here whenever a field was left blank — nothing to spread.
	if (!has_image(asset)) return undefined

	const { width, height, position, sources } = image_parts(asset, attrs, options)

	let style = ""
	if (width && height) style += `--aspect: ${width}/${height};`
	if (position) style += `object-position: ${position.x}% ${position.y}%;`
	if (attrs.style) style += attrs.style

	return {
		loading: "lazy",
		decoding: "async",
		alt: asset.alt ?? "",
		width,
		height,
		style,
		...sources,
		...attrs,
	} as const
}

/**
 * An `<img>`'s attributes for a Storyblok asset, resized by Storyblok's image service: a `srcset`
 * of widths up to the asset's own (or `width`'s), the focal point as the crop's centre and
 * `object-position`, `--aspect`, alt text and lazy loading. Nothing for an empty asset, so it
 * spreads safely. `image.exists(asset)` narrows to one with a file.
 *
 * @example
 * <img {...image(blok.photo, { width: 1048, height: 587, loading: 'eager' })} />
 */
export const image = Object.assign(attrs, { exists: has_image, has_focus })
