import {
	App,
	Modal,
	Notice,
	Plugin,
	PluginSettingTab,
	Setting,
	TFile,
	TFolder,
	TextComponent,
	requestUrl,
} from "obsidian";
import { Readability } from "@mozilla/readability";
import { parseHTML } from "linkedom";
import TurndownService from "turndown";

// ─── Settings ────────────────────────────────────────────────────────────────

type ExtractionMode = "auto" | "readability" | "fullpage" | "selectors";

interface DomainRule {
	domain: string;
	mode: ExtractionMode;
	selectors?: string[];
	removeSelectors?: string[];
}

interface WebToNoteSettings {
	triggerTag: string;
	doneTag: string;
	errorTag: string;
	urlField: string;
	contentMarker: string;
	downloadImages: boolean;
	imageFolder: string;
	defaultVaultFolder: string;
	autoFetchAfterMap: boolean;
	fetchDelayMs: number;
	archiveFolder: string;
	diffFolder: string;
	extractionMode: ExtractionMode;
	minContentLength: number;
	domainRules: DomainRule[];
	removeSelectors: string[];
}

const DEFAULT_SETTINGS: WebToNoteSettings = {
	triggerTag: "clip/fetch",
	doneTag: "clip/done",
	errorTag: "clip/error",
	urlField: "url",
	contentMarker: "<!-- web-content -->",
	downloadImages: true,
	imageFolder: "assets/clips",
	defaultVaultFolder: "",
	autoFetchAfterMap: false,
	fetchDelayMs: 1500,
	archiveFolder: "_archive",
	diffFolder: "_diffs",
	extractionMode: "fullpage",
	minContentLength: 500,
	domainRules: [],
	removeSelectors: [
		"nav", "header", "footer",
		"[role='navigation']", "[role='banner']", "[role='contentinfo']",
		".navbar", ".nav", ".header", ".footer", ".site-header", ".site-footer",
		".cookie-banner", ".popup", ".modal",
		"#hubspot-form", ".hs-form", ".newsletter-signup",
		".blog-share-links", ".share-links", ".social-share",
		".consent_banner", ".consent_components",
		"script", "style", "noscript", "iframe", "svg",
	],
};

// ─── Sitemap types ───────────────────────────────────────────────────────────

interface SitemapEntry {
	url: string;
	lastmod?: string;
	changefreq?: string;
	priority?: string;
}

interface UrlGroup {
	slug: string;
	label: string;
	entries: SitemapEntry[];
}

// ─── SEO types ───────────────────────────────────────────────────────────────

interface SeoAuditResult {
	score: number;
	title: { value: string; length: number; ok: boolean };
	metaDescription: { value: string; length: number; ok: boolean };
	h1: { count: number; value: string; ok: boolean };
	headingHierarchy: { ok: boolean; detail: string };
	images: { total: number; withoutAlt: number; ok: boolean };
	internalLinks: number;
	externalLinks: number;
	wordCount: number;
	canonical: { value: string; ok: boolean };
	indexable: boolean;
	ogTitle: boolean;
	ogDescription: boolean;
	ogImage: boolean;
	schemaOrg: boolean;
	htmlSizeKb: number;
	issues: string[];
}

// ─── Main Plugin ─────────────────────────────────────────────────────────────

export default class WebToNotePlugin extends Plugin {
	settings: WebToNoteSettings = DEFAULT_SETTINGS;
	private processing = new Set<string>();

	async onload() {
		await this.loadSettings();

		this.registerEvent(
			this.app.metadataCache.on("changed", (file) => {
				this.handleFileChange(file);
			})
		);

		this.addCommand({
			id: "map-entire-site",
			name: "Map entire site (sitemap → folders → notes → content)",
			callback: () => {
				new SiteMapModal(this.app, this).open();
			},
		});

		this.addCommand({
			id: "fetch-current-note",
			name: "Fetch web content for current note",
			callback: () => {
				const file = this.app.workspace.getActiveFile();
				if (file) this.processFile(file);
			},
		});

		this.addCommand({
			id: "fetch-all-pending",
			name: "Fetch all pending (clip/fetch) notes",
			callback: () => {
				this.processAllByTag(this.settings.triggerTag);
			},
		});

		this.addCommand({
			id: "retry-all-errors",
			name: "Retry all failed (clip/error) notes",
			callback: () => {
				this.retryAllErrors();
			},
		});

		this.addCommand({
			id: "update-all-content",
			name: "Update all content (re-fetch, archive old, generate diff)",
			callback: () => {
				this.updateAllContent();
			},
		});

		this.addCommand({
			id: "update-current-note",
			name: "Update current note (re-fetch, archive old, generate diff)",
			callback: () => {
				const file = this.app.workspace.getActiveFile();
				if (file) this.updateSingleNote(file);
			},
		});

		this.addCommand({
			id: "refresh-dashboard",
			name: "Refresh site dashboard",
			callback: () => {
				new RefreshDashboardModal(this.app, this).open();
			},
		});

		this.addCommand({
			id: "curate-category",
			name: "Curate category (review and clean up fetched content)",
			callback: () => {
				const file = this.app.workspace.getActiveFile();
				if (file && file.parent) {
					new CurateCategoryModal(this.app, this, file.parent).open();
				} else {
					new Notice("Open a note inside a category folder first");
				}
			},
		});

		this.addCommand({
			id: "seo-overview",
			name: "SEO Overview (show pages with issues)",
			callback: () => {
				new SeoOverviewModal(this.app, this).open();
			},
		});

		this.addSettingTab(new WebToNoteSettingTab(this.app, this));
	}

	async loadSettings() {
		this.settings = Object.assign({}, DEFAULT_SETTINGS, await this.loadData());
	}

	async saveSettings() {
		await this.saveData(this.settings);
	}

	// ─── Hashing ───────────────────────────────────────────────────────────

	private hashContent(text: string): string {
		let hash = 0;
		for (let i = 0; i < text.length; i++) {
			const chr = text.charCodeAt(i);
			hash = ((hash << 5) - hash) + chr;
			hash |= 0;
		}
		// Convert to hex, ensure positive
		return (hash >>> 0).toString(16).padStart(8, "0");
	}

	// ─── URL normalization ─────────────────────────────────────────────────

	private async resolveBaseUrl(url: string): Promise<string> {
		// Ensure https
		if (!url.startsWith("http")) url = `https://${url}`;

		// Try the URL as-is first, then with/without www
		const candidates: string[] = [url];

		try {
			const parsed = new URL(url);
			if (parsed.hostname.startsWith("www.")) {
				candidates.push(url.replace("://www.", "://"));
			} else {
				candidates.push(url.replace("://", "://www."));
			}
		} catch { /* ignore */ }

		for (const candidate of candidates) {
			try {
				const response = await requestUrl({
					url: candidate,
					headers: {
						"User-Agent": "Mozilla/5.0 (compatible; ObsidianWebToNote/0.1)",
					},
				});

				// requestUrl follows redirects, so response.url may differ
				// Check if we got a valid HTML page
				if (response.text && response.text.length > 100) {
					// Return the final URL (after redirects) origin
					// Parse the response to find canonical or actual origin
					const html = response.text;
					const canonicalMatch = html.match(/<link[^>]+rel=["']canonical["'][^>]+href=["']([^"']+)["']/i);
					if (canonicalMatch) {
						try {
							const canonicalOrigin = new URL(canonicalMatch[1]).origin;
							return canonicalOrigin;
						} catch { /* fall through */ }
					}
					return candidate;
				}
			} catch {
				// try next candidate
			}
		}

		// If nothing worked, return original
		return url;
	}

	// ─── Site Mapping ──────────────────────────────────────────────────────

	async mapSite(siteUrl: string, vaultFolder: string) {
		const baseUrl = await this.resolveBaseUrl(siteUrl.replace(/\/+$/, ""));

		new Notice(`Web to Note: fetching sitemap from ${baseUrl}...`);
		const entries = await this.fetchSitemap(baseUrl);

		if (entries.length === 0) {
			new Notice("Web to Note: no URLs found in sitemap");
			return;
		}

		new Notice(`Web to Note: found ${entries.length} URLs. Creating structure...`);

		const groups = this.groupUrls(entries, baseUrl);

		await this.ensureFolder(vaultFolder);

		let totalNotes = 0;
		for (const group of groups) {
			const groupFolder = `${vaultFolder}/${group.label}`;
			await this.ensureFolder(groupFolder);

			for (const entry of group.entries) {
				await this.createEntryNote(entry, groupFolder, group.label);
				totalNotes++;
			}
		}

		await this.createDashboard(baseUrl, vaultFolder, groups);

		new Notice(`Web to Note: created ${totalNotes} notes in ${vaultFolder}/`);

		if (this.settings.autoFetchAfterMap) {
			new Notice("Web to Note: starting content fetch...");
			await this.processAllByTag(this.settings.triggerTag);
		}
	}

	private async fetchSitemap(baseUrl: string): Promise<SitemapEntry[]> {
		// Try multiple common sitemap locations, including www variant
		let altBase = baseUrl;
		try {
			const parsed = new URL(baseUrl);
			if (parsed.hostname.startsWith("www.")) {
				altBase = baseUrl.replace("://www.", "://");
			} else {
				altBase = baseUrl.replace("://", "://www.");
			}
		} catch { /* ignore */ }

		const candidates = [
			`${baseUrl}/sitemap.xml`,
			`${baseUrl}/sitemap_index.xml`,
			`${baseUrl}/wp-sitemap.xml`,
			`${altBase}/sitemap.xml`,
			`${altBase}/sitemap_index.xml`,
			`${altBase}/wp-sitemap.xml`,
			`${baseUrl}/sitemap/sitemap-index.xml`,
		];

		const allEntries: SitemapEntry[] = [];

		try {
			let xml: string | null = null;

			for (const url of candidates) {
				xml = await this.fetchText(url);
				if (xml && (xml.includes("<urlset") || xml.includes("<sitemapindex"))) {
					new Notice(`Web to Note: found sitemap at ${url}`);
					break;
				}
				xml = null;
			}

			if (!xml) {
				new Notice("Web to Note: could not find sitemap. Tried sitemap.xml, sitemap_index.xml, wp-sitemap.xml");
				return [];
			}

			if (xml.includes("<sitemapindex")) {
				let subSitemapUrls = this.extractTagContent(xml, "loc");
				// Resolve relative sub-sitemap URLs
				let origin = "";
				try { origin = new URL(baseUrl).origin; } catch { /* */ }
				if (origin) {
					subSitemapUrls = subSitemapUrls.map((u) =>
						u.startsWith("/") ? origin + u : (!u.startsWith("http") ? origin + "/" + u : u)
					);
				}
				new Notice(`Web to Note: sitemap index with ${subSitemapUrls.length} sub-sitemaps`);
				for (const subUrl of subSitemapUrls) {
					const subXml = await this.fetchText(subUrl);
					if (subXml) {
						allEntries.push(...this.parseSitemapXml(subXml, baseUrl));
					}
				}
			} else {
				allEntries.push(...this.parseSitemapXml(xml, baseUrl));
			}
		} catch (err) {
			console.error("Sitemap fetch error:", err);
			new Notice(`Web to Note: error fetching sitemap - ${err}`);
		}

		return allEntries;
	}

	private parseSitemapXml(xml: string, baseUrl: string = ""): SitemapEntry[] {
		const entries: SitemapEntry[] = [];
		const urlBlocks = xml.match(/<url>([\s\S]*?)<\/url>/g) || [];

		let origin = "";
		try { origin = new URL(baseUrl).origin; } catch { /* */ }

		for (const block of urlBlocks) {
			let loc = this.extractFirstTag(block, "loc");
			if (!loc) continue;

			// Resolve relative URLs
			if (loc.startsWith("/") && origin) {
				loc = origin + loc;
			} else if (!loc.startsWith("http") && origin) {
				loc = origin + "/" + loc;
			}

			entries.push({
				url: loc,
				lastmod: this.extractFirstTag(block, "lastmod") || undefined,
				changefreq: this.extractFirstTag(block, "changefreq") || undefined,
				priority: this.extractFirstTag(block, "priority") || undefined,
			});
		}

		return entries;
	}

	private extractTagContent(xml: string, tag: string): string[] {
		const regex = new RegExp(`<${tag}>([^<]+)</${tag}>`, "g");
		const results: string[] = [];
		let match;
		while ((match = regex.exec(xml)) !== null) {
			results.push(match[1].trim());
		}
		return results;
	}

	private extractFirstTag(xml: string, tag: string): string | null {
		const match = xml.match(new RegExp(`<${tag}>([^<]+)</${tag}>`));
		return match ? match[1].trim() : null;
	}

	private groupUrls(entries: SitemapEntry[], baseUrl: string): UrlGroup[] {
		const groupMap = new Map<string, SitemapEntry[]>();

		for (const entry of entries) {
			let path: string;
			try {
				const parsed = new URL(entry.url);
				path = parsed.pathname;
			} catch {
				path = entry.url;
			}

			path = path.replace(/^\/+/, "");
			const segments = path.split("/").filter(Boolean);
			let groupSlug: string;

			if (segments.length === 0) {
				groupSlug = "_root";
			} else if (segments.length === 1) {
				groupSlug = "_pages";
			} else {
				groupSlug = segments[0];
			}

			if (!groupMap.has(groupSlug)) {
				groupMap.set(groupSlug, []);
			}
			groupMap.get(groupSlug)!.push(entry);
		}

		const labelMap: Record<string, string> = {
			_root: "Home",
			_pages: "Pages",
			"blog-post": "Blog",
			"case-study": "Case Studies",
			solutions: "Solutions",
			docs: "Docs",
			resources: "Resources",
			careers: "Careers",
			events: "Events",
			customers: "Customers",
			integrations: "Integrations",
			changelog: "Changelog",
			tutorials: "Tutorials",
			guides: "Guides",
			api: "API",
		};

		const groups: UrlGroup[] = [];
		for (const [slug, slugEntries] of groupMap) {
			groups.push({
				slug,
				label: labelMap[slug] || this.slugToLabel(slug),
				entries: slugEntries,
			});
		}

		groups.sort((a, b) => {
			if (a.slug === "_root") return -1;
			if (b.slug === "_root") return 1;
			if (a.slug === "_pages") return -1;
			if (b.slug === "_pages") return 1;
			return a.label.localeCompare(b.label);
		});

		return groups;
	}

	private slugToLabel(slug: string): string {
		return slug
			.split("-")
			.map((w) => w.charAt(0).toUpperCase() + w.slice(1))
			.join(" ");
	}

	private async createEntryNote(entry: SitemapEntry, folder: string, category: string) {
		const title = this.urlToTitle(entry.url);
		const filename = this.sanitizeFilename(title);
		const filepath = `${folder}/${filename}.md`;

		if (await this.app.vault.adapter.exists(filepath)) return;

		const content = [
			"---",
			`tags: [${this.settings.triggerTag}, type/webclip]`,
			`url: ${entry.url}`,
			`title: ""`,
			`excerpt: ""`,
			`site: ""`,
			`author: ""`,
			`category: "${category}"`,
			`content_hash: ""`,
			`fetched_at: ""`,
			`version: 0`,
			entry.lastmod ? `lastmod: ${entry.lastmod}` : null,
			`created: ${new Date().toISOString().slice(0, 10)}`,
			"---",
			`# ${title}`,
			"",
			`- **URL:** [${title}](${entry.url})`,
			`- **Category:** ${category}`,
			"",
			this.settings.contentMarker,
		]
			.filter((line) => line !== null)
			.join("\n");

		await this.app.vault.create(filepath, content);
	}

	private urlToTitle(url: string): string {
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

	private sanitizeFilename(name: string): string {
		let safe = name.replace(/[/:*?"<>|\\#^[\]]/g, "");
		safe = safe.replace(/\s+/g, " ").trim();
		if (safe.length > 120) safe = safe.slice(0, 120).trim();
		return safe;
	}

	private async createDashboard(baseUrl: string, vaultFolder: string, groups: UrlGroup[]) {
		const siteName = new URL(baseUrl).hostname.replace(/^www\./, "");
		const prettyName = siteName.charAt(0).toUpperCase() + siteName.slice(1);
		const dashboardName = `${prettyName} - Site Management`;
		const dashboardPath = `${vaultFolder}/${this.sanitizeFilename(dashboardName)}.md`;

		await this.buildDashboard(baseUrl, vaultFolder, dashboardPath, dashboardName, groups);
	}

	async refreshDashboard(vaultFolder: string) {
		// Find the dashboard file (ends with "Site Management.md")
		const files = this.app.vault.getFiles();
		const dashboard = files.find(
			(f) => f.path.startsWith(vaultFolder + "/") && f.basename.endsWith("Site Management")
		);

		if (!dashboard) {
			new Notice("Web to Note: dashboard not found in " + vaultFolder);
			return;
		}

		const cache = this.app.metadataCache.getFileCache(dashboard);
		const baseUrl = cache?.frontmatter?.site || "";

		// Re-scan folder structure to rebuild groups
		const groups = await this.scanVaultGroups(vaultFolder);

		await this.buildDashboard(baseUrl, vaultFolder, dashboard.path, dashboard.basename, groups);
		new Notice("Web to Note: dashboard refreshed");
	}

	private async scanVaultGroups(vaultFolder: string): Promise<UrlGroup[]> {
		const groups: UrlGroup[] = [];
		const root = this.app.vault.getAbstractFileByPath(vaultFolder);
		if (!root || !(root instanceof TFolder)) return groups;

		for (const child of root.children) {
			if (!(child instanceof TFolder)) continue;
			if (child.name.startsWith("_")) continue; // skip _archive, _diffs
			if (child.name === "Authors") continue;

			const entries: SitemapEntry[] = [];
			for (const file of child.children) {
				if (!(file instanceof TFile) || file.extension !== "md") continue;
				const fc = this.app.metadataCache.getFileCache(file);
				const url = fc?.frontmatter?.url;
				if (url) {
					entries.push({ url });
				}
			}

			if (entries.length > 0) {
				groups.push({ slug: child.name, label: child.name, entries });
			}
		}

		groups.sort((a, b) => a.label.localeCompare(b.label));
		return groups;
	}

	private async buildDashboard(
		baseUrl: string,
		vaultFolder: string,
		dashboardPath: string,
		dashboardName: string,
		groups: UrlGroup[],
	) {
		const totalUrls = groups.reduce((sum, g) => sum + g.entries.length, 0);
		const siteName = baseUrl ? new URL(baseUrl).hostname : "site";
		const now = new Date().toISOString().slice(0, 19);

		// Collect status from all notes
		interface NoteStatus {
			filename: string;
			title: string;
			category: string;
			version: number;
			status: string;
			author: string;
			fetchedAt: string;
			seoScore: number;
			wordCount: number;
			url: string;
		}

		const allNotes: NoteStatus[] = [];

		for (const group of groups) {
			// Get actual files in the folder to match by URL
			const folderPath = `${vaultFolder}/${group.label}`;
			const folder = this.app.vault.getAbstractFileByPath(folderPath);
			const folderFiles: TFile[] = [];
			if (folder instanceof TFolder) {
				for (const f of folder.children) {
					if (f instanceof TFile && f.extension === "md") {
						folderFiles.push(f);
					}
				}
			}

			for (const entry of group.entries) {
				// Find the actual file by matching URL in frontmatter
				let matchedFile: TFile | null = null;
				for (const f of folderFiles) {
					const fc = this.app.metadataCache.getFileCache(f);
					if (fc?.frontmatter?.url === entry.url) {
						matchedFile = f;
						break;
					}
				}

				// Fallback: try by computed filename
				if (!matchedFile) {
					const title = this.urlToTitle(entry.url);
					const filename = this.sanitizeFilename(title);
					const possiblePath = `${folderPath}/${filename}.md`;
					const f = this.app.vault.getAbstractFileByPath(possiblePath);
					if (f instanceof TFile) matchedFile = f;
				}

				const displayName = matchedFile ? matchedFile.basename : this.sanitizeFilename(this.urlToTitle(entry.url));
				let version = 0;
				let status = "pending";
				let author = "";
				let fetchedAt = "";
				let seoScore = -1;
				let wordCount = 0;

				if (matchedFile) {
					const fc = this.app.metadataCache.getFileCache(matchedFile);
					if (fc?.frontmatter) {
						const fm = fc.frontmatter;
						version = typeof fm.version === "number" ? fm.version : (parseInt(fm.version) || 0);
						author = fm.author || "";
						fetchedAt = fm.fetched_at || "";
						seoScore = parseInt(fm.seo_score) || -1;
						wordCount = parseInt(fm.word_count) || 0;

						if (author.startsWith('"') && author.endsWith('"')) {
							author = author.slice(1, -1);
						}

						const tags = this.getAllTags(fc);
						if (tags.includes(this.settings.doneTag)) {
							status = "done";
						} else if (tags.includes(this.settings.errorTag)) {
							status = "error";
						} else if (tags.includes(this.settings.triggerTag)) {
							status = "pending";
						}
					}
				}

				allNotes.push({
					filename: displayName,
					title: displayName,
					category: group.label,
					version,
					status,
					author,
					fetchedAt,
					seoScore,
					wordCount,
					url: entry.url,
				});
			}
		}

		// Stats
		const doneCount = allNotes.filter((n) => n.status === "done").length;
		const errorCount = allNotes.filter((n) => n.status === "error").length;
		const pendingCount = allNotes.filter((n) => n.status === "pending").length;

		const lines: string[] = [
			"---",
			"tags: [type/dashboard, type/sitemap]",
			`site: ${baseUrl}`,
			`updated_at: ${now}`,
			`total_pages: ${totalUrls}`,
			`fetched: ${doneCount}`,
			`pending: ${pendingCount}`,
			`errors: ${errorCount}`,
			"---",
			`# ${dashboardName}`,
			"",
			`Site: [${siteName}](${baseUrl})`,
			`Last updated: **${now}**`,
			"",
			"## Summary",
			"",
			`| Status | Count |`,
			`|--------|-----|`,
			`| \uD83D\uDFE2 Fetched | ${doneCount} |`,
			`| \u23F3 Pending | ${pendingCount} |`,
			`| \uD83D\uDD34 Error | ${errorCount} |`,
			`| **Total** | **${totalUrls}** |`,
			"",
			"## Categories",
			"",
			"| Category | Notes | Fetched | Errors |",
			"|-----------|-------|---------|--------|",
		];

		for (const group of groups) {
			const groupNotes = allNotes.filter((n) => n.category === group.label);
			const gDone = groupNotes.filter((n) => n.status === "done").length;
			const gErr = groupNotes.filter((n) => n.status === "error").length;
			lines.push(`| ${group.label} | ${groupNotes.length} | ${gDone} | ${gErr} |`);
		}

		lines.push("");

		// Per-category tables
		for (const group of groups) {
			const groupNotes = allNotes.filter((n) => n.category === group.label);
			lines.push(`## ${group.label}`);
			lines.push("");
			lines.push("| Status | Note | SEO | Words | Author | Updated |");
			lines.push("|:------:|------|:---:|------:|--------|------------|");

			for (const note of groupNotes) {
				const statusIcon =
					note.status === "done"
						? "\uD83D\uDFE2"
						: note.status === "error"
							? "\uD83D\uDD34"
							: "\u23F3";
				let seoIcon = "";
				if (note.seoScore >= 90) seoIcon = "\uD83D\uDFE2";
				else if (note.seoScore >= 70) seoIcon = "\uD83D\uDFE1";
				else if (note.seoScore >= 50) seoIcon = "\uD83D\uDFE0";
				else if (note.seoScore >= 0) seoIcon = "\uD83D\uDD34";
				const seo = note.seoScore >= 0 ? `${seoIcon} ${note.seoScore}` : "-";
				const words = note.wordCount > 0 ? `${note.wordCount}` : "-";
				const rawAuth = note.author || "-";
				const auth = rawAuth !== "-" ? `[[${this.sanitizeFilename(rawAuth)}\\|${rawAuth}]]` : "-";
				const fetched = note.fetchedAt || "-";

				lines.push(`| ${statusIcon} | [[${note.filename}]] | ${seo} | ${words} | ${auth} | ${fetched} |`);
			}

			lines.push("");
		}

		const content = lines.join("\n");

		if (await this.app.vault.adapter.exists(dashboardPath)) {
			const file = this.app.vault.getAbstractFileByPath(dashboardPath);
			if (file instanceof TFile) {
				await this.app.vault.modify(file, content);
			}
		} else {
			await this.app.vault.create(dashboardPath, content);
		}
	}

	// ─── Fetch (single note) ───────────────────────────────────────────────

	private handleFileChange(file: TFile) {
		if (this.processing.has(file.path)) return;

		const cache = this.app.metadataCache.getFileCache(file);
		if (!cache?.frontmatter) return;

		const tags = this.getAllTags(cache);
		if (!tags.includes(this.settings.triggerTag)) return;

		const url = cache.frontmatter[this.settings.urlField];
		if (!url || typeof url !== "string") return;

		this.processFile(file);
	}

	private getAllTags(cache: ReturnType<typeof this.app.metadataCache.getFileCache>): string[] {
		if (!cache) return [];
		const tags: string[] = [];

		if (cache.frontmatter?.tags) {
			const fmTags = cache.frontmatter.tags;
			if (Array.isArray(fmTags)) {
				tags.push(...fmTags);
			} else if (typeof fmTags === "string") {
				tags.push(fmTags);
			}
		}

		if (cache.tags) {
			for (const t of cache.tags) {
				tags.push(t.tag.replace(/^#/, ""));
			}
		}

		return tags;
	}

	// ─── Batch operations ──────────────────────────────────────────────────

	async processAllByTag(tag: string) {
		const files = this.app.vault.getMarkdownFiles();
		let count = 0;
		let errors = 0;

		for (const file of files) {
			const cache = this.app.metadataCache.getFileCache(file);
			if (!cache?.frontmatter) continue;

			const tags = this.getAllTags(cache);
			if (!tags.includes(tag)) continue;

			const url = cache.frontmatter[this.settings.urlField];
			if (!url || typeof url !== "string") continue;

			try {
				await this.processFile(file);
				count++;
			} catch {
				errors++;
			}

			if (this.settings.fetchDelayMs > 0) {
				await this.delay(this.settings.fetchDelayMs);
			}
		}

		new Notice(`Web to Note: ${count} done, ${errors} errors`);

		await this.tryRefreshDashboards();
	}

	async retryAllErrors() {
		new Notice("Web to Note: retrying failed notes...");

		const files = this.app.vault.getMarkdownFiles();
		let count = 0;
		let stillFailed = 0;

		for (const file of files) {
			const cache = this.app.metadataCache.getFileCache(file);
			if (!cache?.frontmatter) continue;

			const tags = this.getAllTags(cache);
			if (!tags.includes(this.settings.errorTag)) continue;

			const url = cache.frontmatter[this.settings.urlField];
			if (!url || typeof url !== "string") continue;

			// Reset tag from error to fetch before retrying
			let content = await this.app.vault.read(file);
			content = this.replaceFrontmatterTag(content, this.settings.errorTag, this.settings.triggerTag);
			// Clear error fields
			content = this.setFrontmatterField(content, "error", "");
			content = this.setFrontmatterField(content, "error_at", "");
			await this.app.vault.modify(file, content);

			try {
				await this.processFile(file);
				count++;
			} catch {
				stillFailed++;
			}

			if (this.settings.fetchDelayMs > 0) {
				await this.delay(this.settings.fetchDelayMs);
			}
		}

		new Notice(`Web to Note: retried ${count + stillFailed}, ${count} recovered, ${stillFailed} still failing`);

		await this.tryRefreshDashboards();
	}

	// ─── Process single file ───────────────────────────────────────────────

	async processFile(file: TFile) {
		if (this.processing.has(file.path)) return;
		this.processing.add(file.path);

		try {
			const cache = this.app.metadataCache.getFileCache(file);
			if (!cache?.frontmatter) {
				new Notice(`Web to Note: no frontmatter in ${file.name}`);
				return;
			}

			const url = cache.frontmatter[this.settings.urlField];
			if (!url || typeof url !== "string") {
				new Notice(`Web to Note: no "${this.settings.urlField}" field in ${file.name}`);
				return;
			}

			new Notice(`Web to Note: fetching ${file.basename}...`);

			const html = await this.fetchText(url);
			if (!html) {
				await this.markAsError(file, "Failed to fetch URL");
				return;
			}

			const article = this.extractContent(html, url);
			if (!article) {
				await this.markAsError(file, "Could not extract content (Readability returned null)");
				return;
			}

			let markdown = this.htmlToMarkdown(article.content, url);

			if (this.settings.downloadImages) {
				markdown = await this.downloadImages(markdown, file);
			}

			// Inject author wikilinks into content
			const authorNames = this.parseAuthorNames(article.byline);
			const knownAuthors = await this.getKnownAuthors(file);
			const allAuthors = [...new Set([...authorNames, ...knownAuthors])];
			markdown = this.injectAuthorWikilinks(markdown, allAuthors);

			// Run SEO on-page audit
			const seoAudit = this.runSeoAudit(html, url, markdown);

			const contentHash = this.hashContent(markdown);
			const now = new Date().toISOString().slice(0, 19);

			// Get current version
			const currentVersion = cache.frontmatter.version;
			const newVersion = (typeof currentVersion === "number" ? currentVersion : 0) + 1;

			await this.updateNote(file, {
				title: article.title,
				excerpt: article.excerpt,
				content: markdown,
				siteName: article.siteName,
				byline: article.byline,
				contentHash,
				fetchedAt: now,
				version: newVersion,
				extractionMethod: article.extractionMethod,
				seoAudit,
			});

			new Notice(`Web to Note: ${file.basename} done (v${newVersion}, ${article.extractionMethod})`);

			// Create/update author note
			if (article.byline) {
				await this.ensureAuthorNote(file, article.byline);
			}

			// Also check for mentions of known authors in the content
			for (const name of knownAuthors) {
				if (markdown.includes(`[[${this.sanitizeFilename(name)}|${name}]]`)) {
					await this.createOrUpdateAuthorNote(file, name, "mentioned");
				}
			}
		} catch (err) {
			console.error("Web to Note error:", err);
			await this.markAsError(file, String(err));
			new Notice(`Web to Note: error - ${file.name}`);
		} finally {
			this.processing.delete(file.path);
		}
	}

	// ─── Authors ───────────────────────────────────────────────────────────

	private parseAuthorNames(byline: string): string[] {
		if (!byline) return [];
		return byline
			.split(/,|\band\b|&/)
			.map((a) => a.trim())
			.filter((a) => a.length > 1 && a.length < 100);
	}

	private async getKnownAuthors(file: TFile): Promise<string[]> {
		const siteFolder = file.parent?.parent?.path;
		if (!siteFolder) return [];

		const authorsDir = `${siteFolder}/Authors`;
		const folder = this.app.vault.getAbstractFileByPath(authorsDir);
		if (!folder || !(folder instanceof TFolder)) return [];

		return folder.children
			.filter((f): f is TFile => f instanceof TFile && f.extension === "md")
			.map((f) => f.basename);
	}

	private injectAuthorWikilinks(markdown: string, authorNames: string[]): string {
		let result = markdown;
		for (const name of authorNames) {
			if (!name || name.length < 2) continue;
			const safeName = this.sanitizeFilename(name);
			// Escape special regex characters in the name
			const escapedName = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
			// Replace plain text name with wikilink, but not if already inside a wikilink
			// Negative lookbehind for [[ and negative lookahead for ]]
			const regex = new RegExp(`(?<!\\[\\[)(?<!\\|)\\b(${escapedName})\\b(?!\\]\\])(?!\\|)`, "g");
			result = result.replace(regex, `[[${safeName}|$1]]`);
		}
		return result;
	}

	private async ensureAuthorNote(file: TFile, byline: string) {
		const authorNames = this.parseAuthorNames(byline);
		for (const authorName of authorNames) {
			await this.createOrUpdateAuthorNote(file, authorName, "author");
		}
	}

	private async createOrUpdateAuthorNote(file: TFile, authorName: string, role: string = "author") {
		const siteFolder = file.parent?.parent?.path;
		if (!siteFolder) return;

		const authorsDir = `${siteFolder}/Authors`;
		await this.ensureFolder(authorsDir);

		const safeAuthorName = this.sanitizeFilename(authorName);
		const authorPath = `${authorsDir}/${safeAuthorName}.md`;

		const cache = this.app.metadataCache.getFileCache(file);
		const category = cache?.frontmatter?.category || "Uncategorized";
		const rawTitle = cache?.frontmatter?.title || file.basename;
		const cleanTitle = typeof rawTitle === "string" ? rawTitle.replace(/^"|"$/g, "") : file.basename;

		if (await this.app.vault.adapter.exists(authorPath)) {
			const authorFile = this.app.vault.getAbstractFileByPath(authorPath);
			if (authorFile instanceof TFile) {
				const content = await this.app.vault.read(authorFile);
				// Check if this file is already referenced
				if (!content.includes(`[[${file.basename}`)) {
					const newEntry = `| [[${file.basename}\\|${cleanTitle}]] | ${category} | ${role} |`;
					const updatedContent = content.replace(
						"<!-- content-list-end -->",
						`${newEntry}\n<!-- content-list-end -->`,
					);
					await this.app.vault.modify(authorFile, updatedContent);
				}
			}
		} else {
			const rawSite = cache?.frontmatter?.site || "";
			const cleanSite = typeof rawSite === "string" ? rawSite.replace(/^"|"$/g, "") : "";

			const content = [
				"---",
				"tags: [type/author]",
				`name: "${authorName}"`,
				`site: "${cleanSite}"`,
				`created: ${new Date().toISOString().slice(0, 10)}`,
				"---",
				`# ${authorName}`,
				"",
				`Author at ${cleanSite || "unknown site"}.`,
				"",
				"## Content",
				"",
				"| Title | Category | Role |",
				"|-------|----------|------|",
				`| [[${file.basename}\\|${cleanTitle}]] | ${category} | ${role} |`,
				"<!-- content-list-end -->",
			].join("\n");

			await this.app.vault.create(authorPath, content);
		}
	}

	// ─── Error handling ────────────────────────────────────────────────────

	private async markAsError(file: TFile, errorMsg: string) {
		try {
			let content = await this.app.vault.read(file);

			// Replace trigger tag with error tag
			content = this.replaceFrontmatterTag(content, this.settings.triggerTag, this.settings.errorTag);
			content = this.setFrontmatterField(content, "error", errorMsg);
			content = this.setFrontmatterField(content, "error_at", new Date().toISOString().slice(0, 19));

			await this.app.vault.modify(file, content);
		} catch (err) {
			console.error("Failed to mark file as error:", err);
		}
	}

	// ─── Update (re-fetch with versioning) ─────────────────────────────────

	async updateAllContent() {
		const files = this.app.vault.getMarkdownFiles();
		let updated = 0;
		let unchanged = 0;
		let errors = 0;

		new Notice("Web to Note: checking all notes for updates...");

		for (const file of files) {
			const cache = this.app.metadataCache.getFileCache(file);
			if (!cache?.frontmatter) continue;

			const tags = this.getAllTags(cache);
			if (!tags.includes(this.settings.doneTag)) continue;

			const url = cache.frontmatter[this.settings.urlField];
			if (!url || typeof url !== "string") continue;

			try {
				const result = await this.updateSingleNote(file);
				if (result === "updated") updated++;
				else if (result === "unchanged") unchanged++;
			} catch {
				errors++;
			}

			if (this.settings.fetchDelayMs > 0) {
				await this.delay(this.settings.fetchDelayMs);
			}
		}

		new Notice(`Web to Note: ${updated} updated, ${unchanged} unchanged, ${errors} errors`);

		// Refresh dashboard after update
		await this.tryRefreshDashboards();
	}

	private async tryRefreshDashboards() {
		// Find all dashboard files and refresh them
		const files = this.app.vault.getMarkdownFiles();
		for (const file of files) {
			if (file.basename.endsWith("Site Management")) {
				const parentFolder = file.parent?.path;
				if (parentFolder) {
					await this.refreshDashboard(parentFolder);
				}
			}
		}
	}

	async updateSingleNote(file: TFile): Promise<"updated" | "unchanged" | "error"> {
		if (this.processing.has(file.path)) return "unchanged";
		this.processing.add(file.path);

		try {
			const cache = this.app.metadataCache.getFileCache(file);
			if (!cache?.frontmatter) return "unchanged";

			const url = cache.frontmatter[this.settings.urlField];
			if (!url || typeof url !== "string") return "unchanged";

			const oldHash = cache.frontmatter.content_hash || "";

			new Notice(`Web to Note: checking ${file.basename}...`);

			const html = await this.fetchText(url);
			if (!html) return "error";

			const article = this.extractContent(html, url);
			if (!article) return "error";

			let newMarkdown = this.htmlToMarkdown(article.content, url);
			const newHash = this.hashContent(newMarkdown);

			// No changes
			if (newHash === oldHash) {
				return "unchanged";
			}

			new Notice(`Web to Note: ${file.basename} changed, archiving old version...`);

			// Download images for the new version
			if (this.settings.downloadImages) {
				newMarkdown = await this.downloadImages(newMarkdown, file);
			}

			// 1. Archive old version
			const oldContent = await this.app.vault.read(file);
			await this.archiveNote(file, oldContent);

			// 2. Extract old body for diff
			const oldBody = this.extractBody(oldContent);

			// 3. Get version info
			const currentVersion = cache.frontmatter.version;
			const newVersion = (typeof currentVersion === "number" ? currentVersion : 0) + 1;
			const now = new Date().toISOString().slice(0, 19);

			// 4. Update note with new content
			await this.updateNote(file, {
				title: article.title,
				excerpt: article.excerpt,
				content: newMarkdown,
				siteName: article.siteName,
				byline: article.byline,
				contentHash: newHash,
				fetchedAt: now,
				version: newVersion,
				extractionMethod: article.extractionMethod,
			});

			// 5. Create diff note
			await this.createDiffNote(file, oldBody, newMarkdown, newVersion, oldHash, newHash);

			new Notice(`Web to Note: ${file.basename} updated to v${newVersion}`);

			if (article.byline) {
				await this.ensureAuthorNote(file, article.byline);
			}

			return "updated";
		} catch (err) {
			console.error("Update error:", err);
			return "error";
		} finally {
			this.processing.delete(file.path);
		}
	}

	private async archiveNote(file: TFile, content: string) {
		const parentPath = file.parent?.path || "";
		const archiveDir = `${parentPath}/${this.settings.archiveFolder}`;
		await this.ensureFolder(archiveDir);

		const cache = this.app.metadataCache.getFileCache(file);
		const version = cache?.frontmatter?.version || 0;
		const date = new Date().toISOString().slice(0, 10);

		const archiveName = `${file.basename} (v${version} ${date})`;
		const archivePath = `${archiveDir}/${this.sanitizeFilename(archiveName)}.md`;

		// Tag as archived
		let archivedContent = this.replaceFrontmatterTag(content, this.settings.doneTag, "clip/archived");
		archivedContent = this.setFrontmatterField(archivedContent, "archived_at", new Date().toISOString().slice(0, 19));
		archivedContent = this.setFrontmatterField(archivedContent, "original_note", `[[${file.basename}]]`);

		if (await this.app.vault.adapter.exists(archivePath)) {
			const existing = this.app.vault.getAbstractFileByPath(archivePath);
			if (existing instanceof TFile) {
				await this.app.vault.modify(existing, archivedContent);
			}
		} else {
			await this.app.vault.create(archivePath, archivedContent);
		}
	}

	private async createDiffNote(
		file: TFile,
		oldBody: string,
		newBody: string,
		newVersion: number,
		oldHash: string,
		newHash: string,
	) {
		const parentPath = file.parent?.path || "";
		const diffDir = `${parentPath}/${this.settings.diffFolder}`;
		await this.ensureFolder(diffDir);

		const date = new Date().toISOString().slice(0, 10);
		const diffName = `${file.basename} (diff v${newVersion - 1}→v${newVersion} ${date})`;
		const diffPath = `${diffDir}/${this.sanitizeFilename(diffName)}.md`;

		const oldLines = oldBody.split("\n");
		const newLines = newBody.split("\n");
		const diff = this.generateDiff(oldLines, newLines);

		const content = [
			"---",
			"tags: [type/diff, clip/diff]",
			`note: "[[${file.basename}]]"`,
			`from_version: ${newVersion - 1}`,
			`to_version: ${newVersion}`,
			`from_hash: "${oldHash}"`,
			`to_hash: "${newHash}"`,
			`diffed_at: ${new Date().toISOString().slice(0, 19)}`,
			"---",
			`# Diff: ${file.basename}`,
			"",
			`Comparison between v${newVersion - 1} and v${newVersion} of [[${file.basename}]].`,
			"",
			"## Summary",
			"",
			`- **Lines added:** ${diff.added}`,
			`- **Lines removed:** ${diff.removed}`,
			`- **Previous hash:** \`${oldHash}\``,
			`- **New hash:** \`${newHash}\``,
			"",
			"## Links",
			"",
			`- Current note: [[${file.basename}]]`,
			`- Archived version: [[${file.basename} (v${newVersion - 1} ${date})]]`,
			"",
			"## Diff",
			"",
			"```diff",
			diff.text,
			"```",
		].join("\n");

		if (await this.app.vault.adapter.exists(diffPath)) {
			const existing = this.app.vault.getAbstractFileByPath(diffPath);
			if (existing instanceof TFile) {
				await this.app.vault.modify(existing, content);
			}
		} else {
			await this.app.vault.create(diffPath, content);
		}
	}

	private generateDiff(
		oldLines: string[],
		newLines: string[],
	): { text: string; added: number; removed: number } {
		const output: string[] = [];
		let added = 0;
		let removed = 0;

		// Simple LCS-based diff
		const oldSet = new Set(oldLines.map((l, i) => `${i}:${l}`));
		const newSet = new Set(newLines.map((l, i) => `${i}:${l}`));

		const oldMap = new Map<string, number[]>();
		for (let i = 0; i < oldLines.length; i++) {
			const line = oldLines[i];
			if (!oldMap.has(line)) oldMap.set(line, []);
			oldMap.get(line)!.push(i);
		}

		const newMap = new Map<string, number[]>();
		for (let i = 0; i < newLines.length; i++) {
			const line = newLines[i];
			if (!newMap.has(line)) newMap.set(line, []);
			newMap.get(line)!.push(i);
		}

		// Find lines only in old (removed) and only in new (added)
		const maxLines = Math.max(oldLines.length, newLines.length);
		let oi = 0;
		let ni = 0;

		while (oi < oldLines.length || ni < newLines.length) {
			if (oi < oldLines.length && ni < newLines.length && oldLines[oi] === newLines[ni]) {
				// Context line (skip empty lines for brevity)
				if (oldLines[oi].trim()) {
					output.push(` ${oldLines[oi]}`);
				}
				oi++;
				ni++;
			} else if (ni < newLines.length && (oi >= oldLines.length || !oldMap.has(newLines[ni]) || this.lineUsedBefore(newLines[ni], newMap, ni))) {
				if (newLines[ni].trim()) {
					output.push(`+${newLines[ni]}`);
					added++;
				}
				ni++;
			} else if (oi < oldLines.length) {
				if (oldLines[oi].trim()) {
					output.push(`-${oldLines[oi]}`);
					removed++;
				}
				oi++;
			} else {
				ni++;
			}

			// Cap output to avoid huge diffs
			if (output.length > 500) {
				output.push("... (diff truncated, too many changes)");
				break;
			}
		}

		// If nothing meaningful, show summary only
		if (output.length === 0) {
			output.push("(no visible text differences)");
		}

		return { text: output.join("\n"), added, removed };
	}

	private lineUsedBefore(line: string, lineMap: Map<string, number[]>, currentIndex: number): boolean {
		const indices = lineMap.get(line);
		if (!indices) return false;
		return indices[0] < currentIndex;
	}

	private extractBody(content: string): string {
		const marker = this.settings.contentMarker;
		const idx = content.indexOf(marker);
		if (idx === -1) return "";
		return content.substring(idx + marker.length).trim();
	}

	// ─── SEO On-Page Audit ─────────────────────────────────────────────────

	private runSeoAudit(html: string, url: string, markdown: string): SeoAuditResult {
		const { document } = parseHTML(html);
		const issues: string[] = [];

		// Title
		const titleEl = document.querySelector("title");
		const ogTitleEl = document.querySelector('meta[property="og:title"]');
		const titleValue = titleEl?.textContent?.trim() || "";
		const titleLen = titleValue.length;
		const titleOk = titleLen >= 30 && titleLen <= 65;
		if (!titleValue) issues.push("Missing title tag");
		else if (titleLen < 30) issues.push(`Title too short (${titleLen} chars, min 30)`);
		else if (titleLen > 65) issues.push(`Title too long (${titleLen} chars, max 65)`);

		// Meta description
		const metaDescEl = document.querySelector('meta[name="description"]') || document.querySelector('meta[property="og:description"]');
		const metaDescValue = metaDescEl?.getAttribute("content")?.trim() || "";
		const metaDescLen = metaDescValue.length;
		const metaDescOk = metaDescLen >= 120 && metaDescLen <= 160;
		if (!metaDescValue) issues.push("Missing meta description");
		else if (metaDescLen < 120) issues.push(`Meta description too short (${metaDescLen} chars, min 120)`);
		else if (metaDescLen > 160) issues.push(`Meta description too long (${metaDescLen} chars, max 160)`);

		// H1
		const h1Els = Array.from(document.querySelectorAll("h1"));
		const h1Count = h1Els.length;
		const h1Value = h1Els[0]?.textContent?.trim() || "";
		const h1Ok = h1Count === 1;
		if (h1Count === 0) issues.push("Missing H1 tag");
		else if (h1Count > 1) issues.push(`Multiple H1 tags (${h1Count})`);

		// Heading hierarchy
		const headings = Array.from(document.querySelectorAll("h1, h2, h3, h4, h5, h6"));
		let hierarchyOk = true;
		let hierarchyDetail = "";
		const levels = headings.map((h) => parseInt(h.tagName.substring(1)));
		for (let i = 1; i < levels.length; i++) {
			if (levels[i] - levels[i - 1] > 1) {
				hierarchyOk = false;
				hierarchyDetail = `Skips from H${levels[i - 1]} to H${levels[i]}`;
				issues.push(`Heading hierarchy broken: ${hierarchyDetail}`);
				break;
			}
		}
		if (!hierarchyDetail) hierarchyDetail = `${headings.length} headings, structure ok`;

		// Images
		const images = Array.from(document.querySelectorAll("img"));
		const imagesWithoutAlt = images.filter((img) => {
			const alt = img.getAttribute("alt");
			return !alt || alt.trim().length === 0;
		});
		const imagesOk = imagesWithoutAlt.length === 0;
		if (imagesWithoutAlt.length > 0) issues.push(`${imagesWithoutAlt.length} images without alt text`);

		// Links
		const allLinks = Array.from(document.querySelectorAll("a[href]"));
		let origin = "";
		try { origin = new URL(url).origin; } catch { /* */ }
		let internalLinks = 0;
		let externalLinks = 0;
		for (const a of allLinks) {
			const href = a.getAttribute("href") || "";
			if (href.startsWith("#") || href.startsWith("javascript")) continue;
			if (href.startsWith("/") || href.startsWith(origin)) {
				internalLinks++;
			} else if (href.startsWith("http")) {
				externalLinks++;
			}
		}

		// Word count
		const wordCount = markdown.split(/\s+/).filter((w) => w.length > 0).length;
		if (wordCount < 300) issues.push(`Low word count (${wordCount}, recommended 300+)`);

		// Canonical
		const canonicalEl = document.querySelector('link[rel="canonical"]');
		const canonicalValue = canonicalEl?.getAttribute("href") || "";
		const canonicalOk = canonicalValue.length > 0;
		if (!canonicalOk) issues.push("Missing canonical URL");

		// Robots / indexable
		const robotsEl = document.querySelector('meta[name="robots"]');
		const robotsContent = robotsEl?.getAttribute("content") || "";
		const indexable = !robotsContent.includes("noindex");
		if (!indexable) issues.push("Page has noindex directive");

		// Open Graph
		const ogTitle = !!document.querySelector('meta[property="og:title"]');
		const ogDescription = !!document.querySelector('meta[property="og:description"]');
		const ogImage = !!document.querySelector('meta[property="og:image"]');
		if (!ogTitle) issues.push("Missing og:title");
		if (!ogDescription) issues.push("Missing og:description");
		if (!ogImage) issues.push("Missing og:image");

		// Schema.org
		const schemaScripts = Array.from(document.querySelectorAll('script[type="application/ld+json"]'));
		const schemaOrg = schemaScripts.length > 0;
		if (!schemaOrg) issues.push("No Schema.org structured data");

		// HTML size
		const htmlSizeKb = Math.round(html.length / 1024);

		// Calculate score (0-100)
		let score = 100;
		const deductions: Record<string, number> = {
			"Missing title tag": 15,
			"Missing meta description": 10,
			"Missing H1 tag": 10,
			"Missing canonical URL": 5,
			"Missing og:title": 3,
			"Missing og:description": 3,
			"Missing og:image": 3,
			"No Schema.org structured data": 5,
		};
		for (const issue of issues) {
			for (const [pattern, points] of Object.entries(deductions)) {
				if (issue.includes(pattern) || issue === pattern) {
					score -= points;
					break;
				}
			}
			// Generic deductions
			if (issue.includes("too short") || issue.includes("too long")) score -= 3;
			if (issue.includes("without alt")) score -= Math.min(10, imagesWithoutAlt.length * 2);
			if (issue.includes("Multiple H1")) score -= 5;
			if (issue.includes("hierarchy broken")) score -= 5;
			if (issue.includes("Low word count")) score -= 5;
			if (issue.includes("noindex")) score -= 10;
		}
		score = Math.max(0, score);

		return {
			score,
			title: { value: titleValue, length: titleLen, ok: titleOk },
			metaDescription: { value: metaDescValue, length: metaDescLen, ok: metaDescOk },
			h1: { count: h1Count, value: h1Value, ok: h1Ok },
			headingHierarchy: { ok: hierarchyOk, detail: hierarchyDetail },
			images: { total: images.length, withoutAlt: imagesWithoutAlt.length, ok: imagesOk },
			internalLinks,
			externalLinks,
			wordCount,
			canonical: { value: canonicalValue, ok: canonicalOk },
			indexable,
			ogTitle,
			ogDescription,
			ogImage,
			schemaOrg,
			htmlSizeKb,
			issues,
		};
	}

	// ─── HTTP ──────────────────────────────────────────────────────────────

	async fetchTextPublic(url: string): Promise<string | null> {
		return this.fetchText(url);
	}

	private async fetchText(url: string): Promise<string | null> {
		try {
			const response = await requestUrl({
				url,
				headers: {
					"User-Agent": "Mozilla/5.0 (compatible; ObsidianWebToNote/0.1)",
					Accept: "text/html,application/xhtml+xml,application/xml",
				},
			});
			return response.text;
		} catch (err: unknown) {
			const errMsg = err instanceof Error ? err.message : String(err);
			const isRateLimit = errMsg.includes("429") || errMsg.toLowerCase().includes("rate");
			const isBlocked = errMsg.includes("403") || errMsg.includes("401");

			if (isRateLimit) {
				new Notice(`Web to Note: rate limited on ${url}, will retry later`);
			} else if (isBlocked) {
				new Notice(`Web to Note: blocked (403/401) on ${url}`);
			} else {
				new Notice(`Web to Note: failed to fetch ${url}`);
			}

			console.error("Fetch error:", err);
			return null;
		}
	}

	// ─── Content extraction ────────────────────────────────────────────────

	private extractContent(
		html: string,
		url: string,
	): {
		title: string;
		content: string;
		excerpt: string;
		siteName: string;
		byline: string;
		extractionMethod: string;
	} | null {
		const { document } = parseHTML(html);

		const base = document.createElement("base");
		base.setAttribute("href", url);
		document.head.appendChild(base);

		// Determine extraction mode
		let mode = this.settings.extractionMode;
		let customSelectors: string[] | undefined;
		let customRemove: string[] | undefined;

		// Check domain rules
		const hostname = new URL(url).hostname;
		for (const rule of this.settings.domainRules) {
			if (hostname.includes(rule.domain)) {
				mode = rule.mode;
				customSelectors = rule.selectors;
				customRemove = rule.removeSelectors;
				break;
			}
		}

		// Extract title and metadata from <head>
		const titleEl = document.querySelector("title");
		const ogTitle = document.querySelector('meta[property="og:title"]');
		const ogDesc = document.querySelector('meta[property="og:description"]');
		const ogSite = document.querySelector('meta[property="og:site_name"]');
		const metaAuthor = document.querySelector('meta[name="author"]');

		const metaTitle = ogTitle?.getAttribute("content") || titleEl?.textContent || "";
		const metaExcerpt = ogDesc?.getAttribute("content") || "";
		const metaSiteName = ogSite?.getAttribute("content") || "";
		const metaByline = metaAuthor?.getAttribute("content") || "";

		// Mode: selectors
		if (mode === "selectors" && customSelectors && customSelectors.length > 0) {
			const html = this.extractBySelectors(document, customSelectors, customRemove);
			if (html) {
				return {
					title: metaTitle,
					content: html,
					excerpt: metaExcerpt,
					siteName: metaSiteName,
					byline: metaByline,
					extractionMethod: "selectors",
				};
			}
		}

		// Mode: readability (strict)
		if (mode === "readability") {
			const cloned = parseHTML(document.toString()).document;
			const reader = new Readability(cloned as unknown as Document);
			const article = reader.parse();
			if (article) {
				return {
					title: article.title || metaTitle,
					content: article.content || "",
					excerpt: article.excerpt || metaExcerpt,
					siteName: article.siteName || metaSiteName,
					byline: article.byline || metaByline,
					extractionMethod: "readability",
				};
			}
			return null;
		}

		// Mode: fullpage
		if (mode === "fullpage") {
			const html = this.extractFullPage(document, customRemove);
			return {
				title: metaTitle,
				content: html,
				excerpt: metaExcerpt,
				siteName: metaSiteName,
				byline: metaByline,
				extractionMethod: "fullpage",
			};
		}

		// Mode: auto (try Readability, fallback to fullpage if too short)
		const cloned = parseHTML(document.toString()).document;
		const reader = new Readability(cloned as unknown as Document);
		const article = reader.parse();

		if (article && article.content && article.content.length >= this.settings.minContentLength) {
			return {
				title: article.title || metaTitle,
				content: article.content,
				excerpt: article.excerpt || metaExcerpt,
				siteName: article.siteName || metaSiteName,
				byline: article.byline || metaByline,
				extractionMethod: "readability",
			};
		}

		// Readability got too little content, fallback to fullpage
		console.log(
			`Web to Note: Readability extracted only ${article?.content?.length || 0} chars for ${url}, falling back to fullpage`
		);

		const fullHtml = this.extractFullPage(document, customRemove);
		if (fullHtml.length > 0) {
			return {
				title: article?.title || metaTitle,
				content: fullHtml,
				excerpt: article?.excerpt || metaExcerpt,
				siteName: article?.siteName || metaSiteName,
				byline: article?.byline || metaByline,
				extractionMethod: "fullpage-fallback",
			};
		}

		return null;
	}

	private extractFullPage(document: ReturnType<typeof parseHTML>["document"], customRemove?: string[]): string {
		const removeSelectors = customRemove || this.settings.removeSelectors;

		// Remove unwanted elements by selector
		for (const selector of removeSelectors) {
			try {
				const elements = Array.from(document.querySelectorAll(selector));
				for (const el of elements) {
					el.remove();
				}
			} catch {
				// selector may not be valid in linkedom
			}
		}

		// Remove anchor navigation links (href starts with #)
		try {
			const anchorLinks = Array.from(document.querySelectorAll('a[href^="#"]'));
			for (const el of anchorLinks) {
				el.remove();
			}
		} catch { /* ignore */ }

		// Remove share links (Twitter, Facebook, LinkedIn)
		try {
			const allLinks = Array.from(document.querySelectorAll("a"));
			for (const el of allLinks) {
				const href = el.getAttribute("href") || "";
				const text = (el.textContent || "").trim();
				const isShare = href.includes("twitter.com/intent") ||
					href.includes("facebook.com/sharer") ||
					href.includes("linkedin.com/shareArticle");
				const isEmpty = text.length === 0 && href.startsWith("http");
				if (isShare || isEmpty) {
					el.remove();
				}
			}
		} catch { /* ignore */ }

		// Remove bare URL text nodes (e.g. the page's own URL appearing as visible text)
		try {
			const allLinks = Array.from(document.querySelectorAll("a"));
			for (const el of allLinks) {
				const href = el.getAttribute("href") || "";
				const text = (el.textContent || "").trim();
				if (text === href && href.startsWith("http")) {
					el.remove();
				}
			}
		} catch { /* ignore */ }

		// Convert card-style links (<a> wrapping images + headings) into clean markup
		try {
			const allLinks = Array.from(document.querySelectorAll("a"));
			for (const el of allLinks) {
				const href = el.getAttribute("href") || "";
				const hasHeading = el.querySelector("h1, h2, h3, h4, h5, h6");
				const hasImg = el.querySelector("img");
				if (hasHeading || (hasImg && (el.textContent || "").trim().length > 10)) {
					const text = (el.textContent || "").trim().replace(/\s+/g, " ");
					const replacement = document.createElement("div");
					replacement.innerHTML = `<p><strong><a href="${href}">${text}</a></strong></p>`;
					el.replaceWith(replacement);
				}
			}
		} catch { /* ignore */ }

		// Resolve relative URLs to absolute
		try {
			const base = document.querySelector("base");
			const baseHref = base?.getAttribute("href") || "";
			let resolvedOrigin = "";
			try { resolvedOrigin = new URL(baseHref).origin; } catch { /* ignore */ }

			if (resolvedOrigin) {
				const relLinks = Array.from(document.querySelectorAll('a[href^="/"]'));
				for (const el of relLinks) {
					const href = el.getAttribute("href") || "";
					el.setAttribute("href", resolvedOrigin + href);
				}
				const relImgs = Array.from(document.querySelectorAll('img[src^="/"]'));
				for (const el of relImgs) {
					const src = el.getAttribute("src") || "";
					el.setAttribute("src", resolvedOrigin + src);
				}
			}
		} catch { /* ignore */ }

		// Try <main> first, then <article>, then <body>
		const main = document.querySelector("main");
		const article = document.querySelector("article");
		const body = document.querySelector("body");

		const target = main || article || body;
		return target ? target.innerHTML : "";
	}

	private extractBySelectors(
		document: ReturnType<typeof parseHTML>["document"],
		selectors: string[],
		customRemove?: string[],
	): string | null {
		const removeSelectors = customRemove || this.settings.removeSelectors;

		// Remove unwanted elements first
		for (const selector of removeSelectors) {
			try {
				const elements = Array.from(document.querySelectorAll(selector));
				for (const el of elements) {
					el.remove();
				}
			} catch {
				// skip
			}
		}

		const parts: string[] = [];
		for (const selector of selectors) {
			try {
				const elements = Array.from(document.querySelectorAll(selector));
				for (const el of elements) {
					parts.push(el.innerHTML);
				}
			} catch {
				// skip
			}
		}

		if (parts.length === 0) return null;
		return parts.join("\n\n");
	}

	private htmlToMarkdown(html: string, baseUrl: string): string {
		let origin = "";
		try {
			origin = new URL(baseUrl).origin;
		} catch {
			// keep empty
		}

		const turndown = new TurndownService({
			headingStyle: "atx",
			codeBlockStyle: "fenced",
			bulletListMarker: "-",
		});

		turndown.addRule("removeScripts", {
			filter: ["script", "style", "noscript"],
			replacement: () => "",
		});

		// Remove anchor links pointing to same-page sections (#challenge, #solution, etc.)
		turndown.addRule("removeAnchorNav", {
			filter: (node) => {
				if (node.nodeName !== "A") return false;
				const href = (node as HTMLElement).getAttribute("href") || "";
				return href.startsWith("#");
			},
			replacement: () => "",
		});

		// Remove empty share links (Twitter, Facebook, LinkedIn with no text)
		turndown.addRule("removeShareLinks", {
			filter: (node) => {
				if (node.nodeName !== "A") return false;
				const href = (node as HTMLElement).getAttribute("href") || "";
				const text = (node.textContent || "").trim();
				const isShare = href.includes("twitter.com/intent") ||
					href.includes("facebook.com/sharer") ||
					href.includes("linkedin.com/shareArticle");
				return isShare || (text.length === 0 && href.startsWith("http"));
			},
			replacement: () => "",
		});

		// Remove bare URLs that appear as text (leftover from fullpage extraction)
		turndown.addRule("removeBareUrls", {
			filter: (node) => {
				if (node.nodeName !== "A") return false;
				const href = (node as HTMLElement).getAttribute("href") || "";
				const text = (node.textContent || "").trim();
				// Link where the visible text IS the URL itself
				return text === href && href.startsWith("http");
			},
			replacement: () => "",
		});

		// Handle card-style links (<a> wrapping image + heading/text)
		turndown.addRule("cardLinks", {
			filter: (node) => {
				if (node.nodeName !== "A") return false;
				// Check if this link contains a heading or image
				const hasHeading = node.querySelector && (
					node.querySelector("h1, h2, h3, h4, h5, h6") !== null
				);
				const hasImage = node.querySelector && (
					node.querySelector("img") !== null
				);
				return !!(hasHeading || (hasImage && node.textContent && node.textContent.trim().length > 10));
			},
			replacement: (content, node) => {
				const el = node as HTMLElement;
				let href = el.getAttribute("href") || "";

				// Resolve relative URLs
				if (href.startsWith("/") && origin) {
					href = origin + href;
				}

				// Extract meaningful text (heading text or plain text, skip image syntax)
				const text = (el.textContent || "").trim().replace(/\s+/g, " ");

				if (text) {
					return `\n\n**[${text}](${href})**\n\n`;
				}
				return `\n\n[Link](${href})\n\n`;
			},
		});

		// Resolve relative URLs in regular links
		turndown.addRule("resolveRelativeLinks", {
			filter: (node) => {
				if (node.nodeName !== "A") return false;
				const href = (node as HTMLElement).getAttribute("href") || "";
				return href.startsWith("/") && !!origin;
			},
			replacement: (content, node) => {
				const el = node as HTMLElement;
				const href = origin + (el.getAttribute("href") || "");
				const text = content.trim() || "link";
				return `[${text}](${href})`;
			},
		});

		// Resolve relative URLs in images
		turndown.addRule("resolveRelativeImages", {
			filter: (node) => {
				if (node.nodeName !== "IMG") return false;
				const src = (node as HTMLElement).getAttribute("src") || "";
				return src.startsWith("/") && !!origin;
			},
			replacement: (content, node) => {
				const el = node as HTMLElement;
				const src = origin + (el.getAttribute("src") || "");
				const alt = el.getAttribute("alt") || "";
				return `![${alt}](${src})`;
			},
		});

		let markdown = turndown.turndown(html);
		markdown = markdown.replace(/\n{3,}/g, "\n\n");
		markdown = markdown.trim();

		return markdown;
	}

	// ─── Image download ────────────────────────────────────────────────────

	private async downloadImages(markdown: string, file: TFile): Promise<string> {
		const imageRegex = /!\[([^\]]*)\]\((https?:\/\/[^)]+)\)/g;
		const matches = [...markdown.matchAll(imageRegex)];

		if (matches.length === 0) return markdown;

		const folder = this.settings.imageFolder;
		const noteSlug = file.basename
			.replace(/[^a-zA-Z0-9-]/g, "-")
			.replace(/-+/g, "-")
			.toLowerCase()
			.slice(0, 60);

		const imageDir = `${folder}/${noteSlug}`;

		if (!(await this.app.vault.adapter.exists(imageDir))) {
			await this.app.vault.adapter.mkdir(imageDir);
		}

		let result = markdown;
		let imgIndex = 0;

		for (const match of matches) {
			const [fullMatch, altText, imageUrl] = match;
			try {
				const ext = this.getImageExtension(imageUrl);
				const filename = `img-${String(imgIndex).padStart(2, "0")}${ext}`;
				const localPath = `${imageDir}/${filename}`;

				const response = await requestUrl({
					url: imageUrl,
					headers: {
						"User-Agent": "Mozilla/5.0 (compatible; ObsidianWebToNote/0.1)",
					},
				});

				await this.app.vault.adapter.writeBinary(localPath, response.arrayBuffer);

				result = result.replace(fullMatch, `![${altText}](${localPath})`);
				imgIndex++;
			} catch (err) {
				console.warn(`Web to Note: failed to download image ${imageUrl}`, err);
			}
		}

		return result;
	}

	private getImageExtension(url: string): string {
		try {
			const pathname = new URL(url).pathname.toLowerCase();
			const knownExts = [".png", ".jpg", ".jpeg", ".gif", ".webp", ".svg", ".avif", ".bmp", ".ico"];
			for (const ext of knownExts) {
				if (pathname.endsWith(ext)) return ext;
			}
		} catch {
			// ignore
		}
		return ".webp";
	}

	// ─── Note update ───────────────────────────────────────────────────────

	private async updateNote(
		file: TFile,
		data: {
			title: string;
			excerpt: string;
			content: string;
			siteName: string;
			byline: string;
			contentHash: string;
			fetchedAt: string;
			version: number;
			extractionMethod: string;
			seoAudit?: SeoAuditResult;
		},
	) {
		let content = await this.app.vault.read(file);

		content = this.replaceFrontmatterTag(content, this.settings.triggerTag, this.settings.doneTag);
		content = this.replaceFrontmatterTag(content, this.settings.errorTag, this.settings.doneTag);

		if (data.title) content = this.setFrontmatterField(content, "title", data.title);
		if (data.excerpt) content = this.setFrontmatterField(content, "excerpt", data.excerpt);
		if (data.siteName) content = this.setFrontmatterField(content, "site", data.siteName);
		if (data.byline) content = this.setFrontmatterField(content, "author", data.byline);

		content = this.setFrontmatterField(content, "content_hash", data.contentHash);
		content = this.setFrontmatterField(content, "fetched_at", data.fetchedAt);
		content = this.setFrontmatterField(content, "version", String(data.version));
		content = this.setFrontmatterField(content, "extraction", data.extractionMethod);

		// SEO fields in frontmatter
		if (data.seoAudit) {
			const seo = data.seoAudit;
			content = this.setFrontmatterField(content, "seo_score", String(seo.score));
			content = this.setFrontmatterField(content, "word_count", String(seo.wordCount));
			content = this.setFrontmatterField(content, "html_size_kb", String(seo.htmlSizeKb));
			content = this.setFrontmatterField(content, "images_total", String(seo.images.total));
			content = this.setFrontmatterField(content, "images_no_alt", String(seo.images.withoutAlt));
			content = this.setFrontmatterField(content, "internal_links", String(seo.internalLinks));
			content = this.setFrontmatterField(content, "external_links", String(seo.externalLinks));
			content = this.setFrontmatterField(content, "indexable", seo.indexable ? "true" : "false");
			content = this.setFrontmatterField(content, "has_schema", seo.schemaOrg ? "true" : "false");
		}

		// Clear error fields if present
		content = this.removeFrontmatterField(content, "error");
		content = this.removeFrontmatterField(content, "error_at");

		const marker = this.settings.contentMarker;
		const markerIndex = content.indexOf(marker);

		// Build SEO report section
		let seoReport = "";
		if (data.seoAudit) {
			seoReport = this.buildSeoReport(data.seoAudit);
		}

		const fullContent = seoReport
			? `${seoReport}\n\n${data.content}`
			: data.content;

		if (markerIndex !== -1) {
			const before = content.substring(0, markerIndex + marker.length);
			content = `${before}\n\n${fullContent}`;
		} else {
			content = `${content}\n\n${marker}\n\n${fullContent}`;
		}

		await this.app.vault.modify(file, content);
	}

	private buildSeoReport(seo: SeoAuditResult): string {
		const check = (ok: boolean) => ok ? "\u2705" : "\u274C";
		const lines: string[] = [
			"## SEO Report",
			"",
			`**Score: ${seo.score}/100**`,
			"",
			"| Check | Status | Detail |",
			"|-------|:------:|--------|",
			`| Title | ${check(seo.title.ok)} | ${seo.title.length} chars |`,
			`| Meta Description | ${check(seo.metaDescription.ok)} | ${seo.metaDescription.length} chars |`,
			`| H1 | ${check(seo.h1.ok)} | ${seo.h1.count} found |`,
			`| Heading Hierarchy | ${check(seo.headingHierarchy.ok)} | ${seo.headingHierarchy.detail} |`,
			`| Images Alt Text | ${check(seo.images.ok)} | ${seo.images.withoutAlt}/${seo.images.total} missing |`,
			`| Canonical URL | ${check(seo.canonical.ok)} | ${seo.canonical.value ? "set" : "missing"} |`,
			`| Indexable | ${check(seo.indexable)} | ${seo.indexable ? "yes" : "noindex"} |`,
			`| Open Graph | ${check(seo.ogTitle && seo.ogDescription && seo.ogImage)} | title:${check(seo.ogTitle)} desc:${check(seo.ogDescription)} img:${check(seo.ogImage)} |`,
			`| Schema.org | ${check(seo.schemaOrg)} | ${seo.schemaOrg ? "found" : "missing"} |`,
			"",
			`**Stats:** ${seo.wordCount} words, ${seo.htmlSizeKb}KB, ${seo.internalLinks} internal links, ${seo.externalLinks} external links`,
			"",
		];

		if (seo.issues.length > 0) {
			lines.push("**Issues:**");
			for (const issue of seo.issues) {
				lines.push(`- ${issue}`);
			}
			lines.push("");
		}

		lines.push("---");
		lines.push("");

		return lines.join("\n");
	}

	private replaceFrontmatterTag(content: string, oldTag: string, newTag: string): string {
		const fmMatch = content.match(/^---\n([\s\S]*?)\n---/);
		if (!fmMatch) return content;

		const fm = fmMatch[1];
		if (!fm.includes(oldTag)) return content;
		const updatedFm = fm.replace(oldTag, newTag);

		return content.replace(`---\n${fm}\n---`, `---\n${updatedFm}\n---`);
	}

	private setFrontmatterField(content: string, field: string, value: string): string {
		const fmMatch = content.match(/^---\n([\s\S]*?)\n---/);
		if (!fmMatch) return content;

		const fm = fmMatch[1];
		const escaped = value.replace(/"/g, '\\"');
		const fieldRegex = new RegExp(`^${field}:.*$`, "m");

		let updatedFm: string;
		if (fieldRegex.test(fm)) {
			updatedFm = fm.replace(fieldRegex, `${field}: "${escaped}"`);
		} else {
			updatedFm = `${fm}\n${field}: "${escaped}"`;
		}

		return content.replace(`---\n${fm}\n---`, `---\n${updatedFm}\n---`);
	}

	private removeFrontmatterField(content: string, field: string): string {
		const fmMatch = content.match(/^---\n([\s\S]*?)\n---/);
		if (!fmMatch) return content;

		const fm = fmMatch[1];
		const fieldRegex = new RegExp(`^${field}:.*\n?`, "m");

		if (!fieldRegex.test(fm)) return content;

		const updatedFm = fm.replace(fieldRegex, "");
		return content.replace(`---\n${fm}\n---`, `---\n${updatedFm}\n---`);
	}

	// ─── Util ──────────────────────────────────────────────────────────────

	// ─── Selector discovery ────────────────────────────────────────────────

	async discoverSelectors(url: string): Promise<{selector: string; preview: string; charCount: number}[]> {
		const html = await this.fetchText(url);
		if (!html) return [];

		const { document } = parseHTML(html);

		// Remove obvious non-content
		const removeList = ["script", "style", "noscript", "iframe", "svg", "link", "meta"];
		for (const tag of removeList) {
			const els = Array.from(document.querySelectorAll(tag));
			for (const el of els) el.remove();
		}

		const results: {selector: string; preview: string; charCount: number}[] = [];
		const seen = new Set<string>();

		// Collect elements with meaningful text
		const candidates = Array.from(document.querySelectorAll("section, article, main, [class], [id], div[class]"));

		for (const el of candidates) {
			const text = (el.textContent || "").trim();
			if (text.length < 50) continue;

			// Build a readable selector
			let selector = el.tagName.toLowerCase();
			const id = el.getAttribute("id");
			const cls = el.getAttribute("class");

			if (id) {
				selector = `#${id}`;
			} else if (cls) {
				const mainClass = cls.split(/\s+/).filter(c =>
					!c.startsWith("w-") && !c.startsWith("is-") && c.length > 2
				)[0];
				if (mainClass) {
					selector = `.${mainClass}`;
				}
			}

			// Skip duplicates and very generic selectors
			if (seen.has(selector)) continue;
			if (["div", "span", "body", "html"].includes(selector)) continue;
			seen.add(selector);

			// Preview: first 120 chars of text
			const preview = text.replace(/\s+/g, " ").slice(0, 120);

			results.push({ selector, preview, charCount: text.length });
		}

		// Sort by content length descending (most content first)
		results.sort((a, b) => b.charCount - a.charCount);

		// Limit to top 30 most meaningful
		return results.slice(0, 30);
	}

	private async ensureFolder(path: string) {
		if (!(await this.app.vault.adapter.exists(path))) {
			await this.app.vault.adapter.mkdir(path);
		}
	}

	private delay(ms: number): Promise<void> {
		return new Promise((resolve) => setTimeout(resolve, ms));
	}
}

// ─── Modal ───────────────────────────────────────────────────────────────────

class SiteMapModal extends Modal {
	plugin: WebToNotePlugin;
	private siteUrl = "";
	private vaultFolder = "";

	constructor(app: App, plugin: WebToNotePlugin) {
		super(app);
		this.plugin = plugin;
		this.vaultFolder = plugin.settings.defaultVaultFolder;
	}

	onOpen() {
		const { contentEl } = this;

		contentEl.createEl("h2", { text: "Map entire site" });
		contentEl.createEl("p", {
			text: "Enter a site URL. The plugin will fetch the sitemap, create folders, notes, and a dashboard. All page content will be captured in full.",
			cls: "setting-item-description",
		});

		new Setting(contentEl).setName("Site URL").setDesc("e.g. https://yoursite.com").addText((text: TextComponent) =>
			text.setPlaceholder("https://example.com").onChange((value) => {
				this.siteUrl = value.trim();
			})
		);

		new Setting(contentEl)
			.setName("Vault folder")
			.setDesc("Where to create the structure in your vault")
			.addText((text: TextComponent) =>
				text.setPlaceholder("Sites/example.com").setValue(this.vaultFolder).onChange((value) => {
					this.vaultFolder = value.trim();
				})
			);

		new Setting(contentEl)
			.setName("Fetch content immediately")
			.setDesc("Start downloading page content right after creating the structure")
			.addToggle((toggle) =>
				toggle.setValue(this.plugin.settings.autoFetchAfterMap).onChange((value) => {
					this.plugin.settings.autoFetchAfterMap = value;
				})
			);

		new Setting(contentEl).addButton((btn) =>
			btn
				.setButtonText("Map site")
				.setCta()
				.onClick(async () => {
					if (!this.siteUrl) {
						new Notice("Please enter a site URL");
						return;
					}

					let url = this.siteUrl.trim();
					if (!url.startsWith("http")) url = `https://${url}`;
					// Strip trailing slashes and paths
					try {
						const parsed = new URL(url);
						url = parsed.origin;
					} catch { /* keep as-is */ }

					let folder = this.vaultFolder;
					if (!folder) {
						try {
							folder = new URL(url).hostname.replace(/^www\./, "");
						} catch {
							folder = "site";
						}
					}

					// Save fullpage as domain rule (normalized, no www/web prefix)
					const hostname = new URL(url).hostname.replace(/^www\./, "").replace(/^web\./, "");
					const rules = this.plugin.settings.domainRules.filter((r) => r.domain !== hostname);
					rules.push({ domain: hostname, mode: "fullpage" });
					this.plugin.settings.domainRules = rules;
					await this.plugin.saveSettings();

					this.close();
					await this.plugin.mapSite(url, folder);
				})
		);
	}

	onClose() {
		this.contentEl.empty();
	}
}

// ─── Curate Category Modal ──────────────────────────────────────────────────

interface ContentSection {
	heading: string;
	level: number;
	fullText: string;
	keep: boolean;
}

class CurateCategoryModal extends Modal {
	plugin: WebToNotePlugin;
	private folder: TFolder;
	private sections: ContentSection[] = [];
	private doneFiles: TFile[] = [];

	constructor(app: App, plugin: WebToNotePlugin, folder: TFolder) {
		super(app);
		this.plugin = plugin;
		this.folder = folder;
	}

	async onOpen() {
		const { contentEl } = this;
		this.modalEl.style.width = "90vw";
		this.modalEl.style.maxWidth = "800px";

		// Find files with content
		const files = this.folder.children.filter(
			(f): f is TFile => f instanceof TFile && f.extension === "md"
		);

		this.doneFiles = files.filter((f) => {
			const cache = this.app.metadataCache.getFileCache(f);
			const tags = cache?.frontmatter?.tags;
			return Array.isArray(tags) && tags.includes(this.plugin.settings.doneTag);
		});

		if (this.doneFiles.length === 0) {
			contentEl.createEl("p", { text: "No fetched notes found in this category. Fetch content first." });
			return;
		}

		// Pick the longest note as sample (most representative)
		let bestFile = this.doneFiles[0];
		let bestLen = 0;
		for (const f of this.doneFiles) {
			const c = await this.app.vault.read(f);
			if (c.length > bestLen) {
				bestLen = c.length;
				bestFile = f;
			}
		}

		const content = await this.app.vault.read(bestFile);
		const marker = this.plugin.settings.contentMarker;
		const markerIdx = content.indexOf(marker);
		if (markerIdx === -1) {
			contentEl.createEl("p", { text: "No content found in sample note." });
			return;
		}

		const body = content.substring(markerIdx + marker.length).trim();
		this.sections = this.parseSections(body);

		if (this.sections.length === 0) {
			contentEl.createEl("p", { text: "Could not identify content sections." });
			return;
		}

		// Header
		contentEl.createEl("h2", { text: `Curate: ${this.folder.name}` });

		const subtitle = contentEl.createEl("p", { cls: "setting-item-description" });
		subtitle.textContent = `Preview from "${bestFile.basename}". Uncheck the sections you want to remove from all ${this.doneFiles.length} notes in this category.`;

		// Sticky action bar at top
		const topBar = contentEl.createEl("div");
		topBar.style.display = "flex";
		topBar.style.gap = "8px";
		topBar.style.marginBottom = "12px";
		topBar.style.position = "sticky";
		topBar.style.top = "0";
		topBar.style.zIndex = "10";
		topBar.style.background = "var(--background-primary)";
		topBar.style.padding = "8px 0";

		const keepAllBtn = topBar.createEl("button", { text: "Keep all" });
		keepAllBtn.addEventListener("click", () => {
			this.sections.forEach((s) => (s.keep = true));
			this.rerenderSections(articleEl);
		});

		const removeNoneBtn = topBar.createEl("button", { text: "Remove all" });
		removeNoneBtn.addEventListener("click", () => {
			this.sections.forEach((s) => (s.keep = false));
			this.rerenderSections(articleEl);
		});

		const countEl = topBar.createEl("span");
		countEl.style.marginLeft = "auto";
		countEl.style.alignSelf = "center";
		countEl.style.color = "var(--text-muted)";
		countEl.style.fontSize = "13px";
		countEl.textContent = `${this.sections.length} sections`;

		// Article view (scrollable)
		const articleEl = contentEl.createEl("div");
		articleEl.style.maxHeight = "55vh";
		articleEl.style.overflowY = "auto";
		articleEl.style.border = "1px solid var(--background-modifier-border)";
		articleEl.style.borderRadius = "8px";
		articleEl.style.padding = "16px 20px";
		articleEl.style.marginBottom = "16px";
		articleEl.style.background = "var(--background-primary)";

		this.renderSections(articleEl);

		// Bottom apply button
		const applyBar = new Setting(contentEl);
		applyBar.addButton((btn) =>
			btn
				.setButtonText(`Apply to all ${this.doneFiles.length} notes in "${this.folder.name}"`)
				.setCta()
				.onClick(async () => {
					const removeSections = this.sections
						.filter((s) => !s.keep)
						.map((s) => s.heading);

					if (removeSections.length === 0) {
						new Notice("All sections kept. Nothing to change.");
						this.close();
						return;
					}

					this.close();

					let count = 0;
					for (const file of this.doneFiles) {
						const modified = await this.removeSectionsFromFile(file, removeSections);
						if (modified) count++;
					}

					new Notice(`Curated ${count} notes. Removed ${removeSections.length} section(s): ${removeSections.join(", ")}`);
				})
		);
	}

	private renderSections(container: HTMLElement) {
		container.empty();

		for (let i = 0; i < this.sections.length; i++) {
			const section = this.sections[i];
			const sectionEl = container.createEl("div");
			sectionEl.style.marginBottom = "20px";
			sectionEl.style.transition = "opacity 0.2s";
			if (!section.keep) {
				sectionEl.style.opacity = "0.3";
			}

			// Section header with checkbox
			const headerRow = sectionEl.createEl("div");
			headerRow.style.display = "flex";
			headerRow.style.alignItems = "center";
			headerRow.style.gap = "10px";
			headerRow.style.marginBottom = "8px";
			headerRow.style.cursor = "pointer";

			const cb = headerRow.createEl("input", { type: "checkbox" }) as HTMLInputElement;
			cb.checked = section.keep;
			cb.style.flexShrink = "0";
			cb.style.width = "18px";
			cb.style.height = "18px";
			cb.style.cursor = "pointer";

			const headingTag = section.level <= 1 ? "h2" : section.level === 2 ? "h3" : "h4";
			const headingEl = headerRow.createEl(headingTag, { text: section.heading });
			headingEl.style.margin = "0";
			headingEl.style.cursor = "pointer";
			headingEl.style.flex = "1";

			// Click on header row toggles checkbox
			const idx = i;
			const toggleFn = () => {
				cb.checked = !cb.checked;
				this.sections[idx].keep = cb.checked;
				sectionEl.style.opacity = cb.checked ? "1" : "0.3";
			};
			headerRow.addEventListener("click", (e) => {
				if (e.target !== cb) toggleFn();
			});
			cb.addEventListener("change", () => {
				this.sections[idx].keep = cb.checked;
				sectionEl.style.opacity = cb.checked ? "1" : "0.3";
			});

			// Section content rendered as readable text
			const bodyEl = sectionEl.createEl("div");
			bodyEl.style.paddingLeft = "28px";
			bodyEl.style.lineHeight = "1.6";
			bodyEl.style.fontSize = "14px";

			this.renderMarkdownContent(bodyEl, section.fullText);

			// Divider
			if (i < this.sections.length - 1) {
				const hr = sectionEl.createEl("hr");
				hr.style.border = "none";
				hr.style.borderTop = "1px solid var(--background-modifier-border)";
				hr.style.margin = "16px 0 0 0";
			}
		}
	}

	private rerenderSections(container: HTMLElement) {
		this.renderSections(container);
	}

	private renderMarkdownContent(container: HTMLElement, text: string) {
		const lines = text.split("\n");

		for (const line of lines) {
			const trimmed = line.trim();
			if (!trimmed) continue;

			// Blockquote
			if (trimmed.startsWith("> ")) {
				const bq = container.createEl("blockquote");
				bq.style.borderLeft = "3px solid var(--interactive-accent)";
				bq.style.paddingLeft = "12px";
				bq.style.margin = "8px 0";
				bq.style.color = "var(--text-muted)";
				bq.style.fontStyle = "italic";
				bq.textContent = trimmed.replace(/^>\s*/, "");
				continue;
			}

			// List item
			if (trimmed.match(/^[-*]\s+/)) {
				const li = container.createEl("div");
				li.style.paddingLeft = "16px";
				li.style.margin = "4px 0";
				li.innerHTML = `&bull; ${this.escapeHtml(trimmed.replace(/^[-*]\s+/, ""))}`;
				continue;
			}

			// Image
			if (trimmed.match(/^!\[/)) {
				const imgInfo = container.createEl("div");
				imgInfo.style.color = "var(--text-faint)";
				imgInfo.style.fontSize = "12px";
				imgInfo.style.fontStyle = "italic";
				imgInfo.style.margin = "4px 0";
				imgInfo.textContent = "[image]";
				continue;
			}

			// Bold text rendering
			const p = container.createEl("p");
			p.style.margin = "6px 0";
			p.innerHTML = this.escapeHtml(trimmed)
				.replace(/\*\*(.+?)\*\*/g, "<strong>$1</strong>")
				.replace(/_(.+?)_/g, "<em>$1</em>");
		}
	}

	private escapeHtml(text: string): string {
		return text
			.replace(/&/g, "&amp;")
			.replace(/</g, "&lt;")
			.replace(/>/g, "&gt;");
	}

	private parseSections(body: string): ContentSection[] {
		const lines = body.split("\n");
		const sections: ContentSection[] = [];
		let currentHeading = "Introduction";
		let currentLevel = 1;
		let currentLines: string[] = [];

		for (let i = 0; i < lines.length; i++) {
			const line = lines[i];
			const headingMatch = line.match(/^(#{1,4})\s+(.+)$/);

			if (headingMatch) {
				// Save previous section
				const text = currentLines.join("\n").trim();
				if (text.length > 0) {
					sections.push({
						heading: currentHeading,
						level: currentLevel,
						fullText: text,
						keep: true,
					});
				}
				currentHeading = headingMatch[2];
				currentLevel = headingMatch[1].length;
				currentLines = [];
			} else {
				currentLines.push(line);
			}
		}

		// Last section
		const text = currentLines.join("\n").trim();
		if (text.length > 0) {
			sections.push({
				heading: currentHeading,
				level: currentLevel,
				fullText: text,
				keep: true,
			});
		}

		return sections;
	}

	private async removeSectionsFromFile(file: TFile, headingsToRemove: string[]): Promise<boolean> {
		const content = await this.app.vault.read(file);
		const marker = this.plugin.settings.contentMarker;
		const markerIdx = content.indexOf(marker);
		if (markerIdx === -1) return false;

		const before = content.substring(0, markerIdx + marker.length);
		const body = content.substring(markerIdx + marker.length).trim();

		const lines = body.split("\n");
		const filteredLines: string[] = [];
		let skipping = false;
		let skipLevel = 0;

		for (const line of lines) {
			const headingMatch = line.match(/^(#{1,4})\s+(.+)$/);

			if (headingMatch) {
				const level = headingMatch[1].length;
				const heading = headingMatch[2];

				if (headingsToRemove.includes(heading)) {
					skipping = true;
					skipLevel = level;
					continue;
				} else if (skipping && level <= skipLevel) {
					// New section at same or higher level, stop skipping
					skipping = false;
				}
			}

			if (!skipping) {
				filteredLines.push(line);
			}
		}

		const newContent = `${before}\n\n${filteredLines.join("\n").trim()}`;

		if (newContent !== content) {
			await this.app.vault.modify(file, newContent);
			return true;
		}
		return false;
	}

	onClose() {
		this.contentEl.empty();
	}
}

// ─── Refresh Dashboard Modal ─────────────────────────────────────────────────

class RefreshDashboardModal extends Modal {
	plugin: WebToNotePlugin;
	private vaultFolder = "";

	constructor(app: App, plugin: WebToNotePlugin) {
		super(app);
		this.plugin = plugin;
	}

	onOpen() {
		const { contentEl } = this;

		contentEl.createEl("h2", { text: "Refresh dashboard" });

		new Setting(contentEl)
			.setName("Site folder")
			.setDesc("The vault folder containing the mapped site")
			.addText((text: TextComponent) =>
				text.setPlaceholder("e.g. Union.AI").onChange((value) => {
					this.vaultFolder = value.trim();
				})
			);

		new Setting(contentEl).addButton((btn) =>
			btn
				.setButtonText("Refresh")
				.setCta()
				.onClick(async () => {
					if (!this.vaultFolder) {
						new Notice("Please enter the site folder");
						return;
					}
					this.close();
					await this.plugin.refreshDashboard(this.vaultFolder);
				})
		);
	}

	onClose() {
		this.contentEl.empty();
	}
}

// ─── SEO Overview Modal ──────────────────────────────────────────────────────

interface SeoPageInfo {
	file: TFile;
	name: string;
	category: string;
	score: number;
	issues: string[];
	wordCount: number;
	url: string;
}

class SeoOverviewModal extends Modal {
	plugin: WebToNotePlugin;

	constructor(app: App, plugin: WebToNotePlugin) {
		super(app);
		this.plugin = plugin;
	}

	async onOpen() {
		const { contentEl } = this;
		this.modalEl.style.width = "90vw";
		this.modalEl.style.maxWidth = "850px";

		contentEl.createEl("h2", { text: "SEO Overview" });

		// Collect all notes with SEO data
		const files = this.app.vault.getMarkdownFiles();
		const pages: SeoPageInfo[] = [];

		for (const file of files) {
			const cache = this.app.metadataCache.getFileCache(file);
			if (!cache?.frontmatter) continue;
			const fm = cache.frontmatter;
			if (!fm.seo_score && fm.seo_score !== 0) continue;

			const score = parseInt(fm.seo_score) || 0;
			const category = typeof fm.category === "string" ? fm.category.replace(/^"|"$/g, "") : "";
			const url = fm.url || "";
			const wordCount = parseInt(fm.word_count) || 0;

			// Read the note to extract issues from SEO Report
			const content = await this.app.vault.read(file);
			const issues: string[] = [];
			const issuesMatch = content.match(/\*\*Issues:\*\*\n((?:- .+\n?)+)/);
			if (issuesMatch) {
				const lines = issuesMatch[1].split("\n");
				for (const line of lines) {
					const clean = line.replace(/^- /, "").trim();
					if (clean) issues.push(clean);
				}
			}

			pages.push({ file, name: file.basename, category, score, issues, wordCount, url });
		}

		if (pages.length === 0) {
			contentEl.createEl("p", { text: "No pages with SEO data found. Run 'Update all content' first." });
			return;
		}

		// Sort by score ascending (worst first)
		pages.sort((a, b) => a.score - b.score);

		// Stats
		const avg = Math.round(pages.reduce((s, p) => s + p.score, 0) / pages.length);
		const critical = pages.filter((p) => p.score < 50);
		const poor = pages.filter((p) => p.score >= 50 && p.score < 70);
		const ok = pages.filter((p) => p.score >= 70 && p.score < 90);
		const good = pages.filter((p) => p.score >= 90);

		const statsEl = contentEl.createEl("div");
		statsEl.style.display = "flex";
		statsEl.style.gap = "16px";
		statsEl.style.marginBottom = "16px";
		statsEl.style.flexWrap = "wrap";

		const statBox = (label: string, value: string, color: string) => {
			const box = statsEl.createEl("div");
			box.style.padding = "10px 16px";
			box.style.borderRadius = "8px";
			box.style.border = `2px solid ${color}`;
			box.style.textAlign = "center";
			box.style.minWidth = "80px";
			const valEl = box.createEl("div");
			valEl.style.fontSize = "22px";
			valEl.style.fontWeight = "700";
			valEl.style.color = color;
			valEl.textContent = value;
			const labelEl = box.createEl("div");
			labelEl.style.fontSize = "11px";
			labelEl.style.color = "var(--text-muted)";
			labelEl.textContent = label;
		};

		statBox("Average", `${avg}`, avg >= 70 ? "#4caf50" : avg >= 50 ? "#ff9800" : "#f44336");
		statBox("Good (90+)", `${good.length}`, "#4caf50");
		statBox("OK (70-89)", `${ok.length}`, "#cddc39");
		statBox("Poor (50-69)", `${poor.length}`, "#ff9800");
		statBox("Critical (<50)", `${critical.length}`, "#f44336");
		statBox("Total", `${pages.length}`, "var(--text-muted)");

		// Filter tabs
		const filterBar = contentEl.createEl("div");
		filterBar.style.display = "flex";
		filterBar.style.gap = "6px";
		filterBar.style.marginBottom = "12px";

		const listEl = contentEl.createEl("div");
		listEl.style.maxHeight = "50vh";
		listEl.style.overflowY = "auto";

		type FilterType = "all" | "critical" | "poor" | "ok" | "good";
		let activeFilter: FilterType = "all";

		const renderList = (filter: FilterType) => {
			listEl.empty();
			let filtered = pages;
			if (filter === "critical") filtered = critical;
			else if (filter === "poor") filtered = poor;
			else if (filter === "ok") filtered = ok;
			else if (filter === "good") filtered = good;

			if (filtered.length === 0) {
				listEl.createEl("p", {
					text: "No pages in this category.",
					cls: "setting-item-description",
				});
				return;
			}

			for (const page of filtered) {
				const card = listEl.createEl("div");
				card.style.padding = "12px 16px";
				card.style.borderBottom = "1px solid var(--background-modifier-border)";

				// Top row: score + name + category
				const topRow = card.createEl("div");
				topRow.style.display = "flex";
				topRow.style.alignItems = "center";
				topRow.style.gap = "10px";
				topRow.style.marginBottom = "6px";

				const scoreEl = topRow.createEl("span");
				scoreEl.style.fontWeight = "700";
				scoreEl.style.fontSize = "18px";
				scoreEl.style.minWidth = "40px";
				if (page.score >= 90) { scoreEl.style.color = "#4caf50"; scoreEl.textContent = `\uD83D\uDFE2 ${page.score}`; }
				else if (page.score >= 70) { scoreEl.style.color = "#cddc39"; scoreEl.textContent = `\uD83D\uDFE1 ${page.score}`; }
				else if (page.score >= 50) { scoreEl.style.color = "#ff9800"; scoreEl.textContent = `\uD83D\uDFE0 ${page.score}`; }
				else { scoreEl.style.color = "#f44336"; scoreEl.textContent = `\uD83D\uDD34 ${page.score}`; }

				const nameEl = topRow.createEl("span");
				nameEl.style.fontWeight = "600";
				nameEl.style.flex = "1";
				nameEl.textContent = page.name;
				nameEl.style.cursor = "pointer";
				nameEl.addEventListener("click", () => {
					this.close();
					this.app.workspace.openLinkText(page.file.path, "", false);
				});

				const catEl = topRow.createEl("span");
				catEl.style.fontSize = "11px";
				catEl.style.color = "var(--text-muted)";
				catEl.style.background = "var(--background-secondary)";
				catEl.style.padding = "2px 8px";
				catEl.style.borderRadius = "10px";
				catEl.textContent = page.category;

				// Stats row
				const statsRow = card.createEl("div");
				statsRow.style.fontSize = "12px";
				statsRow.style.color = "var(--text-muted)";
				statsRow.style.marginBottom = "4px";
				statsRow.textContent = `${page.wordCount} words`;

				// Issues
				if (page.issues.length > 0) {
					const issuesEl = card.createEl("div");
					issuesEl.style.fontSize = "12px";
					issuesEl.style.marginTop = "4px";

					for (const issue of page.issues) {
						const issueRow = issuesEl.createEl("div");
						issueRow.style.color = "#f44336";
						issueRow.style.padding = "2px 0";
						issueRow.textContent = `\u26A0 ${issue}`;
					}
				} else {
					const noIssues = card.createEl("div");
					noIssues.style.fontSize = "12px";
					noIssues.style.color = "#4caf50";
					noIssues.textContent = "\u2705 No issues found";
				}
			}
		};

		const addFilterBtn = (label: string, filter: FilterType, count: number) => {
			const btn = filterBar.createEl("button");
			btn.textContent = `${label} (${count})`;
			btn.style.fontSize = "12px";
			btn.style.padding = "4px 12px";
			btn.style.borderRadius = "12px";
			btn.style.cursor = "pointer";
			if (filter === activeFilter) {
				btn.style.fontWeight = "700";
			}
			btn.addEventListener("click", () => {
				activeFilter = filter;
				// Reset all button styles
				for (const b of Array.from(filterBar.querySelectorAll("button"))) {
					(b as HTMLElement).style.fontWeight = "normal";
				}
				btn.style.fontWeight = "700";
				renderList(filter);
			});
		};

		addFilterBtn("All", "all", pages.length);
		addFilterBtn("\uD83D\uDD34 Critical", "critical", critical.length);
		addFilterBtn("\uD83D\uDFE0 Poor", "poor", poor.length);
		addFilterBtn("\uD83D\uDFE1 OK", "ok", ok.length);
		addFilterBtn("\uD83D\uDFE2 Good", "good", good.length);

		renderList("all");
	}

	onClose() {
		this.contentEl.empty();
	}
}

// ─── Settings Tab ────────────────────────────────────────────────────────────

class WebToNoteSettingTab extends PluginSettingTab {
	plugin: WebToNotePlugin;

	constructor(app: App, plugin: WebToNotePlugin) {
		super(app, plugin);
		this.plugin = plugin;
	}

	display(): void {
		const { containerEl } = this;
		containerEl.empty();

		containerEl.createEl("h3", { text: "Site mapping" });

		new Setting(containerEl)
			.setName("Default vault folder")
			.setDesc("Default folder when mapping a new site (leave blank to auto-detect from hostname)")
			.addText((text) =>
				text
					.setPlaceholder("Sites/example.com")
					.setValue(this.plugin.settings.defaultVaultFolder)
					.onChange(async (value) => {
						this.plugin.settings.defaultVaultFolder = value;
						await this.plugin.saveSettings();
					})
			);

		new Setting(containerEl)
			.setName("Auto-fetch after mapping")
			.setDesc("Automatically start fetching content right after creating the site structure")
			.addToggle((toggle) =>
				toggle.setValue(this.plugin.settings.autoFetchAfterMap).onChange(async (value) => {
					this.plugin.settings.autoFetchAfterMap = value;
					await this.plugin.saveSettings();
				})
			);

		new Setting(containerEl)
			.setName("Fetch delay (ms)")
			.setDesc("Delay between requests when batch-fetching to avoid rate limiting")
			.addText((text) =>
				text
					.setPlaceholder("1500")
					.setValue(String(this.plugin.settings.fetchDelayMs))
					.onChange(async (value) => {
						const num = parseInt(value, 10);
						if (!isNaN(num) && num >= 0) {
							this.plugin.settings.fetchDelayMs = num;
							await this.plugin.saveSettings();
						}
					})
			);

		containerEl.createEl("h3", { text: "Content fetching" });

		new Setting(containerEl)
			.setName("Trigger tag")
			.setDesc("Tag that triggers automatic fetching")
			.addText((text) =>
				text
					.setPlaceholder("clip/fetch")
					.setValue(this.plugin.settings.triggerTag)
					.onChange(async (value) => {
						this.plugin.settings.triggerTag = value;
						await this.plugin.saveSettings();
					})
			);

		new Setting(containerEl)
			.setName("Done tag")
			.setDesc("Tag applied after content is fetched successfully")
			.addText((text) =>
				text
					.setPlaceholder("clip/done")
					.setValue(this.plugin.settings.doneTag)
					.onChange(async (value) => {
						this.plugin.settings.doneTag = value;
						await this.plugin.saveSettings();
					})
			);

		new Setting(containerEl)
			.setName("Error tag")
			.setDesc("Tag applied when fetching fails (rate limit, blocked, network error)")
			.addText((text) =>
				text
					.setPlaceholder("clip/error")
					.setValue(this.plugin.settings.errorTag)
					.onChange(async (value) => {
						this.plugin.settings.errorTag = value;
						await this.plugin.saveSettings();
					})
			);

		new Setting(containerEl)
			.setName("URL field")
			.setDesc("Frontmatter field containing the URL to fetch")
			.addText((text) =>
				text
					.setPlaceholder("url")
					.setValue(this.plugin.settings.urlField)
					.onChange(async (value) => {
						this.plugin.settings.urlField = value;
						await this.plugin.saveSettings();
					})
			);

		containerEl.createEl("h3", { text: "Images" });

		new Setting(containerEl)
			.setName("Download images")
			.setDesc("Download images locally to the vault instead of keeping external URLs")
			.addToggle((toggle) =>
				toggle.setValue(this.plugin.settings.downloadImages).onChange(async (value) => {
					this.plugin.settings.downloadImages = value;
					await this.plugin.saveSettings();
				})
			);

		new Setting(containerEl)
			.setName("Image folder")
			.setDesc("Folder to save downloaded images")
			.addText((text) =>
				text
					.setPlaceholder("assets/clips")
					.setValue(this.plugin.settings.imageFolder)
					.onChange(async (value) => {
						this.plugin.settings.imageFolder = value;
						await this.plugin.saveSettings();
					})
			);

		containerEl.createEl("h3", { text: "Content extraction" });

		new Setting(containerEl)
			.setName("Extraction mode")
			.setDesc(
				"auto: tries Readability, falls back to full page if content is too short. " +
				"readability: strict Readability only. " +
				"fullpage: extracts entire page body (removes nav/header/footer). " +
				"selectors: uses custom CSS selectors."
			)
			.addDropdown((drop) =>
				drop
					.addOption("auto", "Auto (recommended)")
					.addOption("readability", "Readability only")
					.addOption("fullpage", "Full page")
					.addOption("selectors", "CSS Selectors")
					.setValue(this.plugin.settings.extractionMode)
					.onChange(async (value) => {
						this.plugin.settings.extractionMode = value as ExtractionMode;
						await this.plugin.saveSettings();
					})
			);

		new Setting(containerEl)
			.setName("Min content length (auto mode)")
			.setDesc("If Readability extracts less than this many characters, fallback to full page extraction")
			.addText((text) =>
				text
					.setPlaceholder("500")
					.setValue(String(this.plugin.settings.minContentLength))
					.onChange(async (value) => {
						const num = parseInt(value, 10);
						if (!isNaN(num) && num >= 0) {
							this.plugin.settings.minContentLength = num;
							await this.plugin.saveSettings();
						}
					})
			);

		new Setting(containerEl)
			.setName("Domain rules (JSON)")
			.setDesc(
				'Per-domain extraction rules. Format: [{"domain":"example.com","mode":"fullpage"}] or with selectors: [{"domain":"example.com","mode":"selectors","selectors":[".main-content","article"]}]'
			)
			.addTextArea((text) =>
				text
					.setPlaceholder('[{"domain":"example.com","mode":"fullpage"}]')
					.setValue(JSON.stringify(this.plugin.settings.domainRules, null, 2))
					.onChange(async (value) => {
						try {
							const parsed = JSON.parse(value);
							if (Array.isArray(parsed)) {
								this.plugin.settings.domainRules = parsed;
								await this.plugin.saveSettings();
							}
						} catch {
							// invalid JSON, ignore
						}
					})
			);

		containerEl.createEl("h3", { text: "Versioning" });

		new Setting(containerEl)
			.setName("Archive folder")
			.setDesc("Subfolder name for archived old versions (created inside each category folder)")
			.addText((text) =>
				text
					.setPlaceholder("_archive")
					.setValue(this.plugin.settings.archiveFolder)
					.onChange(async (value) => {
						this.plugin.settings.archiveFolder = value;
						await this.plugin.saveSettings();
					})
			);

		new Setting(containerEl)
			.setName("Diff folder")
			.setDesc("Subfolder name for diff notes (created inside each category folder)")
			.addText((text) =>
				text
					.setPlaceholder("_diffs")
					.setValue(this.plugin.settings.diffFolder)
					.onChange(async (value) => {
						this.plugin.settings.diffFolder = value;
						await this.plugin.saveSettings();
					})
			);

		new Setting(containerEl)
			.setName("Content marker")
			.setDesc("HTML comment used to mark where fetched content begins")
			.addText((text) =>
				text
					.setPlaceholder("<!-- web-content -->")
					.setValue(this.plugin.settings.contentMarker)
					.onChange(async (value) => {
						this.plugin.settings.contentMarker = value;
						await this.plugin.saveSettings();
					})
			);
	}
}
