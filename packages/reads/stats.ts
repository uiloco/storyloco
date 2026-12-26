/*
 * The page that says whether the read cache is doing its job, in words anyone on the site's
 * team can read: for each space, how many reads were answered without Storyblok, how many were
 * fetched from it, the changes it told of, and whether it's refusing.
 */

export type Tally = Record<string, number>

export type Seen = {
	name: string | null
	version: string | null
	kept: number
	stale: number
	last_asked_storyblok: string | null
	last_hour: Tally
	last_day: Tally
	last_week: Tally
	hours: Array<{ hour: string; counts: Tally }>
}

const HOUR = 60 * 60 * 1000

/** How many hours the chart shows */
const SHOWN = 48

const safe = (text: string) => text.replace(/[&<>"']/g, c => `&#${c.charCodeAt(0)};`)

const count = (n: number) => n.toLocaleString('en-GB')

const many = (n: number, one: string, more = `${one}s`) => `${count(n)} ${n === 1 ? one : more}`

/** The four things a read can come to, as the chart's series, in the order they stack */
const SERIES = [
	{ key: 'saved', label: 'Answered from the saved copy', of: ['hit', 'absent'] },
	{ key: 'fetched', label: 'Fetched from Storyblok', of: ['miss'] },
	{ key: 'drafts', label: 'Drafts and the editor', of: ['pass'] },
	{ key: 'refused', label: 'Storyblok refused', of: ['stale', 'refused'] }
] as const

const sum = (tally: Tally, keys: ReadonlyArray<string>) =>
	keys.reduce((total, key) => total + (tally[key] ?? 0), 0)

const changes = (tally: Tally) => sum(tally, ['purge some', 'purge all', 'moved'])

function ago(iso: string, now: number) {
	const minutes = Math.max(0, Math.round((now - Date.parse(iso)) / 60_000))
	if (minutes < 1) return 'just now'
	if (minutes < 60) return `${many(minutes, 'minute')} ago`
	const hours = Math.round(minutes / 60)
	if (hours < 48) return `${many(hours, 'hour')} ago`
	return `${many(Math.round(hours / 24), 'day')} ago`
}

/** One line on how the space is doing, with what kind of news it is */
function verdict(of: Seen, now: number): { kind: 'good' | 'critical' | 'quiet'; title: string; text: string } {
	const day = of.last_day
	const served_old = day.stale ?? 0
	const failed = day.refused ?? 0
	// refusing now only if it did this hour or the one before: a day-old refusal is over
	const before = new Date((Math.floor(now / HOUR) - 1) * HOUR).toISOString().slice(0, 13) + ':00Z'
	const lately =
		sum(of.last_hour, ['stale', 'refused']) +
		sum(of.hours.find(each => each.hour === before)?.counts ?? {}, ['stale', 'refused'])
	if (served_old || failed)
		return {
			kind: 'critical',
			title: lately ? 'Storyblok is refusing this space' : 'Storyblok refused this space earlier',
			text:
				`In the last 24 hours Storyblok refused ${many(served_old + failed, 'read')}. ` +
				(served_old
					? `${count(served_old)} ${served_old === 1 ? 'was' : 'were'} answered with the last saved copy, so visitors still saw the page as it was. `
					: '') +
				(failed ? `${count(failed)} had no saved copy to fall back on and failed. ` : '') +
				(lately
					? 'This usually means the space is over its monthly allowance. New publishes will not show until Storyblok answers again.'
					: 'It has not refused anything in the last hour or so.')
		}
	const reads = sum(day, ['hit', 'absent', 'miss'])
	if (!reads)
		return {
			kind: 'quiet',
			title: 'Nothing to report yet',
			text: 'The site has not read anything through the cache in the last 24 hours. Pages already held by the CDN are served without reading at all, so this can be normal on a quiet day.'
		}
	return {
		kind: 'good',
		title: 'Working normally',
		text: 'The site is reading through the cache and Storyblok is answering when asked.'
	}
}

function chart(of: Seen, now: number) {
	const last = Math.floor(now / HOUR)
	const by = new Map(of.hours.map(each => [each.hour, each.counts]))
	const hours = Array.from({ length: SHOWN }, (_, at) => {
		const hour = last - (SHOWN - 1) + at
		const iso = new Date(hour * HOUR).toISOString()
		const counts = by.get(iso.slice(0, 13) + ':00Z') ?? {}
		return {
			iso,
			values: SERIES.map(series => sum(counts, series.of)),
			changed: changes(counts),
			counts
		}
	})
	const top = Math.max(1, ...hours.map(each => each.values.reduce((a, b) => a + b, 0)))
	// a round number at or above the busiest hour, for the axis
	const step = [1, 10, 100, 1000, 10000, 100000, 1000000]
		.flatMap(ten => [1, 1.5, 2, 2.5, 3, 4, 5, 6, 7.5].map(by => by * ten))
		.find(size => Number.isInteger(size) && size * 4 >= top)!
	const max = step * 4
	const W = 760
	const H = 190
	const left = 44
	const base = 150
	const plot = 130
	const slot = (W - left) / SHOWN
	const bar = Math.max(4, slot - 4)
	const y = (value: number) => base - (value / max) * plot

	let marks = ''
	for (let line = 0; line <= 4; line++) {
		const at = y(step * line)
		marks += `<line x1="${left}" x2="${W}" y1="${at}" y2="${at}" class="${line ? 'grid' : 'axis'}"/>`
		marks += `<text x="${left - 8}" y="${at + 4}" text-anchor="end" class="tick">${count(step * line)}</text>`
	}
	hours.forEach((each, at) => {
		const x = left + at * slot + (slot - bar) / 2
		let from = base
		const live = each.values.map((value, series) => ({ value, series })).filter(({ value }) => value)
		live.forEach(({ value, series }, nth) => {
			// at least two pixels, so an hour with one read still shows
			const tall = Math.max(2, (value / max) * plot)
			const to = from - tall
			const gap = nth ? 2 : 0
			const height = Math.max(1, tall - gap)
			const topmost = nth === live.length - 1
			const r = topmost ? Math.min(4, bar / 2, height) : 0
			marks += topmost
				? `<path class="s-${SERIES[series]!.key}" d="M${x},${to + height}V${to + r}q0,${-r} ${r},${-r}h${bar - 2 * r}q${r},0 ${r},${r}V${to + height}z"/>`
				: `<rect class="s-${SERIES[series]!.key}" x="${x}" y="${to}" width="${bar}" height="${height}"/>`
			from = to
		})
		if (each.changed) marks += `<path class="changed" d="M${x + bar / 2},${base + 7}l4,4l-4,4l-4,-4z"/>`
		const time = each.iso.slice(11, 16)
		if (time.endsWith('00') && Number(time.slice(0, 2)) % 6 === 0)
			marks += `<text x="${x + bar / 2}" y="${base + 32}" text-anchor="middle" class="tick">${
				time === '00:00'
					? `${Number(each.iso.slice(8, 10))} ${MONTHS[Number(each.iso.slice(5, 7)) - 1]}`
					: time
			}</text>`
		const told = [
			`${Number(each.iso.slice(8, 10))} ${MONTHS[Number(each.iso.slice(5, 7)) - 1]}, ${time} to ${time.slice(0, 2)}:59`,
			...SERIES.map((series, nth) => `${series.label}: ${count(each.values[nth]!)}`),
			...(each.changed ? [`Changes received from Storyblok: ${count(each.changed)}`] : [])
		].join('|')
		marks += `<rect class="over" x="${left + at * slot}" y="${base - plot}" width="${slot}" height="${plot + 20}" data-tip="${safe(told)}" tabindex="0"/>`
	})

	const rows = hours
		.filter(each => each.values.some(Boolean) || each.changed)
		.reverse()
		.map(
			each =>
				`<tr><th scope="row">${Number(each.iso.slice(8, 10))} ${MONTHS[Number(each.iso.slice(5, 7)) - 1]} ${each.iso.slice(11, 16)}</th>${each.values
					.map(value => `<td>${count(value)}</td>`)
					.join('')}<td>${count(each.changed)}</td></tr>`
		)
		.join('')

	return `<figure>
<figcaption>Reads each hour, last ${SHOWN} hours <span class="quiet">(times are UTC)</span></figcaption>
<ul class="legend">${SERIES.map(series => `<li><i class="s-${series.key}"></i>${series.label}</li>`).join('')}<li><svg width="12" height="12" viewBox="0 0 12 12" aria-hidden="true"><path class="changed" d="M6,1l5,5l-5,5l-5,-5z"/></svg>A change received from Storyblok</li></ul>
<div class="scroll"><svg class="plot" viewBox="0 0 ${W} ${H}" role="img" aria-label="Reads each hour for the last ${SHOWN} hours. The same figures are in the table below.">${marks}</svg></div>
<details><summary>Show these figures as a table</summary>
<table><thead><tr><th scope="col">Hour (UTC)</th>${SERIES.map(series => `<th scope="col">${series.label}</th>`).join('')}<th scope="col">Changes received</th></tr></thead><tbody>${
		rows || `<tr><td colspan="${SERIES.length + 2}">Nothing in the last ${SHOWN} hours.</td></tr>`
	}</tbody></table></details>
</figure>`
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']

const ICONS = {
	good: '<svg viewBox="0 0 20 20" aria-hidden="true"><circle cx="10" cy="10" r="9"/><path d="M5.5 10.5l3 3 6-6.5" fill="none" stroke="#fff" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/></svg>',
	critical:
		'<svg viewBox="0 0 20 20" aria-hidden="true"><path d="M10 1.5l9 16.5H1z"/><path d="M10 7.5v5M10 15v.5" fill="none" stroke="#fff" stroke-width="2" stroke-linecap="round"/></svg>',
	quiet: '<svg viewBox="0 0 20 20" aria-hidden="true"><circle cx="10" cy="10" r="9"/><path d="M6 10h8" fill="none" stroke="#fff" stroke-width="2" stroke-linecap="round"/></svg>'
}

function space(id: string, of: Seen, now: number) {
	const day = of.last_day
	const saved = sum(day, ['hit', 'absent'])
	const fetched = day.miss ?? 0
	const refused = sum(day, ['stale', 'refused'])
	const reads = saved + fetched + refused
	const share = reads ? Math.floor((saved / reads) * 1000) / 10 : null
	const { kind, title, text } = verdict(of, now)
	const week = of.last_week
	const told = (day['purge some'] ?? 0) + (day['purge all'] ?? 0)
	const found = day.moved ?? 0

	const tiles: Array<[string, string, string]> = [
		[
			count(saved),
			'answered from the saved copy',
			'These cost Storyblok nothing and do not count towards the allowance.'
		],
		[
			count(fetched),
			'fetched from Storyblok',
			'The first read of something new, or of something a publish changed. These count towards the allowance.'
		],
		[
			count(told + found),
			told + found === 1 ? 'change received from Storyblok' : 'changes received from Storyblok',
			found
				? `${many(found, 'was', 'were')} found by the cache's own check, which could not tell what had changed and refreshed everything. Now and then is normal. If it keeps happening, check that Storyblok's webhook is reaching the cache.`
				: (day['purge all'] ?? 0)
					? `${many(day['purge some'] ?? 0, 'publish', 'publishes')} refreshed only the pages affected. ${many(day['purge all'] ?? 0, 'other change')} (a move, an unpublish, a datasource) refreshed everything.`
					: 'A publish refreshes only the answers that story appears in.'
		],
		[
			count(of.kept),
			of.kept === 1 ? 'answer saved' : 'answers saved',
			of.stale
				? `${many(of.stale, 'is', 'are')} waiting to be refreshed the next time the site asks.`
				: 'All of them are up to date.'
		]
	]

	return `<section class="space">
<header><h2>${safe(of.name ?? `Space ${id}`)}</h2><p class="quiet">Storyblok space ${safe(id)}</p></header>
<div class="verdict ${kind}">${ICONS[kind]}<div><strong>${title}</strong><p>${text}</p></div></div>
<h3>Last 24 hours</h3>
<div class="hero"><p class="big">${share === null ? 'No reads' : `${share}%`}</p><p>${
		share === null
			? 'through the cache in the last 24 hours'
			: `of ${many(reads, 'read')} were answered without asking Storyblok`
	}</p></div>
<dl class="tiles">${tiles.map(([value, label, note]) => `<div><dt>${label}</dt><dd>${value}</dd><p>${note}</p></div>`).join('')}</dl>
<p class="quiet">${
		of.last_asked_storyblok
			? `Storyblok was last asked for something ${ago(of.last_asked_storyblok, now)}.`
			: 'Storyblok has not been asked for anything yet.'
	} Over the last 7 days: ${count(sum(week, ['hit', 'absent']))} answered from the saved copy, ${count(week.miss ?? 0)} fetched from Storyblok, ${count(sum(week, ['stale', 'refused']))} refused${
		(day.pass ?? 0) || (week.pass ?? 0)
			? `, and ${count(week.pass ?? 0)} drafts or editor reads sent straight on`
			: ''
	}.</p>
${of.hours.length ? chart(of, now) : ''}
</section>`
}

/** The whole page */
export function page(spaces: Record<string, Seen>, now = Date.now()) {
	const all = Object.entries(spaces)
	return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<title>Storyblok read cache</title>
<style>
:root {
	color-scheme: light;
	--page: #f6f6f4; --surface: #ffffff; --text: #191919; --muted: #666666;
	--grid: #e7e7e7; --axis: #c2c2c2; --ring: rgba(11,11,11,.10);
	--saved: #257de0; --fetched: #f47230; --drafts: #00b894;
	--good: #0aac23; --critical: #dc3c3d; --quiet: #8a8a8a;
}
@media (prefers-color-scheme: dark) {
	:root {
		color-scheme: dark;
		--page: #101010; --surface: #191919; --text: #efefef; --muted: #9c9c9c;
		--grid: #303030; --axis: #474747; --ring: rgba(255,255,255,.10);
		--saved: #338ced; --fetched: #e76624; --drafts: #00a888;
	}
}
* { box-sizing: border-box; }
body { margin: 0; background: var(--page); color: var(--text); font: 16px/1.5 system-ui, -apple-system, "Segoe UI", Roboto, sans-serif; }
main { max-width: 880px; margin: 0 auto; padding: 32px 20px 64px; }
h1 { font-size: 28px; line-height: 1.2; margin: 0 0 8px; }
h2 { font-size: 22px; margin: 0; }
h3 { font-size: 13px; letter-spacing: .06em; text-transform: uppercase; color: var(--muted); margin: 28px 0 8px; }
p { margin: 0; }
.lede { color: var(--muted); max-width: 62ch; }
.quiet { color: var(--muted); font-size: 14px; }
.space { background: var(--surface); border: 1px solid var(--ring); border-radius: 14px; padding: 24px; margin-top: 24px; }
.verdict { display: flex; gap: 12px; align-items: flex-start; margin-top: 16px; padding: 14px 16px; border-radius: 10px; border: 1px solid var(--ring); }
.verdict svg { width: 22px; height: 22px; flex: none; margin-top: 2px; }
.verdict p { color: var(--muted); font-size: 15px; }
.verdict.good svg { fill: var(--good); }
.verdict.quiet svg { fill: var(--quiet); }
.verdict.critical { border-color: var(--critical); }
.verdict.critical svg { fill: var(--critical); }
.hero { display: flex; flex-wrap: wrap; align-items: baseline; gap: 4px 14px; }
.big { font-size: 56px; line-height: 1.1; font-weight: 650; letter-spacing: -.02em; font-variant-numeric: tabular-nums; }
.tiles { display: grid; grid-template-columns: repeat(auto-fit, minmax(180px, 1fr)); gap: 12px; margin: 16px 0; }
.tiles div { border: 1px solid var(--ring); border-radius: 10px; padding: 14px; display: flex; flex-direction: column; }
.tiles dt { order: 2; font-size: 14px; font-weight: 600; }
.tiles dd { order: 1; margin: 0; font-size: 30px; line-height: 1.2; font-weight: 650; font-variant-numeric: tabular-nums; }
.tiles p { order: 3; font-size: 13px; color: var(--muted); margin-top: 6px; }
figure { margin: 28px 0 0; position: relative; }
figcaption { font-weight: 600; }
figcaption .quiet { font-weight: 400; }
.legend { list-style: none; display: flex; flex-wrap: wrap; gap: 6px 18px; padding: 0; margin: 8px 0 4px; font-size: 13px; color: var(--muted); }
.legend li { display: flex; align-items: center; gap: 6px; }
.legend i { width: 10px; height: 10px; border-radius: 2px; }
.scroll { overflow-x: auto; }
.plot { width: 100%; min-width: 640px; height: auto; display: block; }
.grid { stroke: var(--grid); stroke-width: 1; }
.axis { stroke: var(--axis); stroke-width: 1; }
.tick { fill: var(--muted); font-size: 11px; }
.s-saved { fill: var(--saved); background: var(--saved); }
.s-fetched { fill: var(--fetched); background: var(--fetched); }
.s-drafts { fill: var(--drafts); background: var(--drafts); }
.s-refused { fill: var(--critical); background: var(--critical); }
.changed { fill: var(--text); }
.over { fill: transparent; outline: none; }
.over:hover, .over:focus-visible { fill: var(--ring); }
.tip { position: fixed; z-index: 2; pointer-events: none; background: var(--text); color: var(--surface); font-size: 13px; line-height: 1.45; padding: 8px 10px; border-radius: 8px; max-width: 280px; }
.tip b { display: block; }
.tip[hidden] { display: none; }
details { margin-top: 10px; font-size: 14px; }
summary { cursor: pointer; color: var(--muted); }
table { border-collapse: collapse; width: 100%; margin-top: 8px; font-variant-numeric: tabular-nums; }
th, td { text-align: right; padding: 6px 8px; border-bottom: 1px solid var(--grid); font-weight: 400; }
thead th { color: var(--muted); font-size: 12px; vertical-align: bottom; }
th:first-child, td[colspan] { text-align: left; white-space: nowrap; }
.how { margin-top: 32px; }
.how dt { font-weight: 600; margin-top: 12px; }
.how dd { margin: 0; color: var(--muted); max-width: 70ch; }
</style>
</head>
<body>
<main>
<h1>Storyblok read cache</h1>
<p class="lede">The site reads Storyblok through a saved copy of its answers. That keeps the space under its monthly allowance, and keeps the site up if Storyblok ever stops answering. This page shows whether that is happening.</p>
${all.length ? all.map(([id, of]) => space(id, of, now)).join('\n') : '<section class="space"><p>No site has read through the cache yet.</p></section>'}
<section class="how">
<h3>What the words mean</h3>
<dl>
<dt>Answered from the saved copy</dt><dd>The cache already had Storyblok's answer and gave it straight back. Storyblok was not asked, so nothing was counted. This also covers addresses with no page, which the cache answers as "not found" itself.</dd>
<dt>Fetched from Storyblok</dt><dd>The cache did not have an up-to-date answer, so it asked Storyblok and saved what came back. Each of these counts towards the allowance. Expect a small burst after every publish.</dd>
<dt>A change received from Storyblok</dt><dd>Storyblok told the site something changed. For a publish, only the answers that story appears in are refreshed. Anything else, such as moving or unpublishing a story, refreshes everything.</dd>
<dt>Storyblok refused</dt><dd>Storyblok would not answer, usually because the space is over its allowance. The cache gives back the last answer it saved, so the site stays up but does not show new changes.</dd>
<dt>Drafts and the editor</dt><dd>Unpublished content is never saved. Those reads go straight to Storyblok and count as they always have.</dd>
</dl>
</section>
</main>
<div class="tip" hidden></div>
<script>
const tip = document.querySelector('.tip')
const show = (el, x, y) => {
	const [when, ...rest] = el.dataset.tip.split('|')
	tip.replaceChildren(Object.assign(document.createElement('b'), { textContent: when }), ...rest.map((line) => Object.assign(document.createElement('div'), { textContent: line })))
	tip.hidden = false
	const box = tip.getBoundingClientRect()
	tip.style.left = Math.max(8, Math.min(x + 14, innerWidth - box.width - 8)) + 'px'
	tip.style.top = Math.max(8, y - box.height - 12) + 'px'
}
// the newest hours are at the right: start there where the chart is wider than the screen
for (const el of document.querySelectorAll('.scroll')) el.scrollLeft = el.scrollWidth
for (const el of document.querySelectorAll('.over')) {
	el.addEventListener('pointermove', (e) => show(el, e.clientX, e.clientY))
	el.addEventListener('pointerleave', () => (tip.hidden = true))
	el.addEventListener('focus', () => { const r = el.getBoundingClientRect(); show(el, r.left, r.top + 40) })
	el.addEventListener('blur', () => (tip.hidden = true))
}
</script>
</body>
</html>`
}
