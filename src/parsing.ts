/**
 * Pure parsing functions extracted from the plugin.
 * No Obsidian dependencies - testable in isolation.
 */

export interface SitemapEntry {
	url: string;
	lastmod?: string;
	changefreq?: string;
	priority?: string;
}

export function parseSitemapXml(xml: string, baseUrl: string = ""): SitemapEntry[] {
	const entries: SitemapEntry[] = [];
	const urlBlocks = xml.match(/<url>([\s\S]*?)<\/url>/g) || [];

	let origin = "";
	try {
		origin = new URL(baseUrl).origin;
	} catch {
		/* */
	}

	for (const block of urlBlocks) {
		let loc = extractFirstTag(block, "loc");
		if (!loc) continue;

		// Resolve relative URLs
		if (loc.startsWith("/") && origin) {
			loc = origin + loc;
		} else if (!loc.startsWith("http") && origin) {
			loc = origin + "/" + loc;
		}

		entries.push({
			url: loc,
			lastmod: extractFirstTag(block, "lastmod") || undefined,
			changefreq: extractFirstTag(block, "changefreq") || undefined,
			priority: extractFirstTag(block, "priority") || undefined,
		});
	}

	return entries;
}

export function parseSitemapIndex(xml: string, baseUrl: string = ""): string[] {
	const locs = extractTagContent(xml, "loc");

	let origin = "";
	try {
		origin = new URL(baseUrl).origin;
	} catch {
		/* */
	}

	if (!origin) return locs;

	return locs.map((u) => {
		if (u.startsWith("/")) return origin + u;
		if (!u.startsWith("http")) return origin + "/" + u;
		return u;
	});
}

export function isSitemapIndex(xml: string): boolean {
	return xml.includes("<sitemapindex");
}

export function extractFirstTag(xml: string, tag: string): string | null {
	const match = xml.match(new RegExp(`<${tag}>([^<]+)</${tag}>`));
	return match ? match[1].trim() : null;
}

export function extractTagContent(xml: string, tag: string): string[] {
	const regex = new RegExp(`<${tag}>([^<]+)</${tag}>`, "g");
	const results: string[] = [];
	let match;
	while ((match = regex.exec(xml)) !== null) {
		results.push(match[1].trim());
	}
	return results;
}

export function urlToTitle(url: string): string {
	try {
		const pathname = new URL(url).pathname;
		const last = pathname.split("/").filter(Boolean).pop();
		if (!last) return "Home";
		return last
			.replace(/-/g, " ")
			.replace(/\b\w/g, (c) => c.toUpperCase());
	} catch {
		return url;
	}
}

export function sanitizeFilename(name: string): string {
	let safe = name.replace(/[/:*?"<>|\\#^[\]]/g, "");
	safe = safe.replace(/\s+/g, " ").trim();
	if (safe.length > 120) safe = safe.slice(0, 120).trim();
	return safe;
}

export function hashContent(text: string): string {
	let hash = 0;
	for (let i = 0; i < text.length; i++) {
		const chr = text.charCodeAt(i);
		hash = ((hash << 5) - hash) + chr;
		hash |= 0;
	}
	return (hash >>> 0).toString(16).padStart(8, "0");
}
