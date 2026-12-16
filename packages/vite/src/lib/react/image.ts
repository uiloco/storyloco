import type { CSSProperties, ImgHTMLAttributes } from "react"
import { has_focus, has_image, image_parts, type Asset, type Options } from "../image_parts.js"

export type { Asset }

type Attributes = ImgHTMLAttributes<HTMLImageElement>

function attrs(
	asset?: Asset | null,
	given: Attributes = {},
	options: Options = { quality: 85 }
): Attributes | undefined {
	// Storyblok assets are optional and their filename is nullable, so an empty
	// asset reaches here whenever a field was left blank — nothing to spread.
	if (!asset || !has_image(asset)) return undefined

	const { width, height, position, sources } = image_parts(asset, given, options)

	const style: CSSProperties & { "--aspect"?: string } = {}
	if (width && height) style["--aspect"] = `${width}/${height}`
	if (position) style.objectPosition = `${position.x}% ${position.y}%`

	return {
		loading: "lazy",
		decoding: "async",
		alt: asset.alt ?? "",
		width,
		height,
		// before `src`, as React writes them: a browser that met `src` first would fetch it, then the one it wants
		sizes: sources.sizes,
		srcSet: sources.srcset,
		src: sources.src,
		...given,
		style: { ...style, ...given.style },
	}
}

/**
 * An `<img>`'s props for a Storyblok asset, resized by Storyblok's image service: a `srcSet` of
 * widths up to the asset's own (or `width`'s), the focal point as the crop's centre and
 * `objectPosition`, `--aspect`, alt text and lazy loading. Nothing for an empty asset, so it
 * spreads safely. `image.exists(asset)` narrows to one with a file.
 *
 * @example
 * ```tsx
 * <img {...image(blok.photo)} />
 * <img {...image(blok.photo, { width: 1048, height: 587, loading: "eager" })} />
 * ```
 */
export const image = Object.assign(attrs, { exists: has_image, has_focus })
