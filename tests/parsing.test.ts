import { describe, it, expect } from "vitest";
import { readFileSync } from "fs";
import { join } from "path";
import {
	parseSitemapXml,
	parseSitemapIndex,
	isSitemapIndex,
	urlToTitle,
	sanitizeFilename,
	hashContent,
} from "../src/parsing";

const FIXTURES = join(__dirname, "fixtures");

// ─── Sitemap parsing with real sitemaps ────────────────────────────────────

describe("parseSitemapXml", () => {
	describe("Union.ai (absolute URLs)", () => {
		const xml = readFileSync(join(FIXTURES, "sitemap-union.xml"), "utf-8");
		const entries = parseSitemapXml(xml, "https://www.union.ai");

		it("should parse all entries", () => {
			expect(entries.length).toBeGreaterThan(100);
		});

		it("should have absolute URLs starting with https://", () => {
			for (const entry of entries) {
				expect(entry.url).toMatch(/^https?:\/\//);
			}
		});

		it("should not have relative URLs", () => {
			for (const entry of entries) {
				expect(entry.url).not.toMatch(/^\//);
			}
		});

		it("should include blog posts", () => {
			const blogs = entries.filter((e) => e.url.includes("/blog-post/"));
			expect(blogs.length).toBeGreaterThan(50);
		});

		it("should include case studies", () => {
			const cases = entries.filter((e) => e.url.includes("/case-study/"));
			expect(cases.length).toBeGreaterThan(10);
		});
	});

	describe("Apache Airflow (relative URLs)", () => {
		const xml = readFileSync(join(FIXTURES, "sitemap-airflow.xml"), "utf-8");

		it("without baseUrl, keeps relative URLs", () => {
			const entries = parseSitemapXml(xml);
			const relative = entries.filter((e) => e.url.startsWith("/"));
			expect(relative.length).toBeGreaterThan(0);
		});

		it("with baseUrl, resolves all URLs to absolute", () => {
			const entries = parseSitemapXml(xml, "https://airflow.apache.org");

			for (const entry of entries) {
				expect(entry.url).toMatch(/^https:\/\/airflow\.apache\.org\//);
			}
		});

		it("should parse blog entries", () => {
			const entries = parseSitemapXml(xml, "https://airflow.apache.org");
			const blogs = entries.filter((e) => e.url.includes("/blog/"));
			expect(blogs.length).toBeGreaterThan(10);
		});

		it("should parse use-case entries", () => {
			const entries = parseSitemapXml(xml, "https://airflow.apache.org");
			const useCases = entries.filter((e) => e.url.includes("/use-cases/"));
			expect(useCases.length).toBeGreaterThan(5);
		});

		it("should include lastmod when present", () => {
			const entries = parseSitemapXml(xml, "https://airflow.apache.org");
			const withLastmod = entries.filter((e) => e.lastmod);
			expect(withLastmod.length).toBeGreaterThan(0);
		});
	});

	describe("Logicainfo WordPress (sitemap index + absolute URLs)", () => {
		const indexXml = readFileSync(join(FIXTURES, "sitemap-logicainfo-index.xml"), "utf-8");
		const postsXml = readFileSync(join(FIXTURES, "sitemap-logicainfo-posts.xml"), "utf-8");

		it("should detect sitemap index", () => {
			expect(isSitemapIndex(indexXml)).toBe(true);
		});

		it("should not detect regular sitemap as index", () => {
			expect(isSitemapIndex(postsXml)).toBe(false);
		});

		it("should extract sub-sitemap URLs from index", () => {
			const subs = parseSitemapIndex(indexXml, "https://www.logicainfo.com.br");
			expect(subs.length).toBeGreaterThan(3);
			for (const sub of subs) {
				expect(sub).toMatch(/^https:\/\//);
				expect(sub).toMatch(/\.xml$/);
			}
		});

		it("should parse posts sitemap with absolute URLs", () => {
			const entries = parseSitemapXml(postsXml, "https://www.logicainfo.com.br");
			expect(entries.length).toBeGreaterThan(50);
			for (const entry of entries) {
				expect(entry.url).toMatch(/^https:\/\/www\.logicainfo\.com\.br\//);
			}
		});
	});
});

// ─── Edge cases ────────────────────────────────────────────────────────────

describe("parseSitemapXml edge cases", () => {
	it("should handle empty XML", () => {
		const entries = parseSitemapXml("", "https://example.com");
		expect(entries).toEqual([]);
	});

	it("should handle XML with no url blocks", () => {
		const xml = '<?xml version="1.0"?><urlset></urlset>';
		const entries = parseSitemapXml(xml, "https://example.com");
		expect(entries).toEqual([]);
	});

	it("should handle mixed relative and absolute URLs", () => {
		const xml = `
			<urlset>
				<url><loc>https://example.com/page1</loc></url>
				<url><loc>/page2</loc></url>
				<url><loc>page3</loc></url>
			</urlset>`;
		const entries = parseSitemapXml(xml, "https://example.com");
		expect(entries[0].url).toBe("https://example.com/page1");
		expect(entries[1].url).toBe("https://example.com/page2");
		expect(entries[2].url).toBe("https://example.com/page3");
	});

	it("should handle URLs with special characters", () => {
		const xml = `
			<urlset>
				<url><loc>https://example.com/blog/hello-world%20test</loc></url>
				<url><loc>https://example.com/page?id=1&amp;type=post</loc></url>
			</urlset>`;
		const entries = parseSitemapXml(xml, "https://example.com");
		expect(entries.length).toBe(2);
		expect(entries[0].url).toContain("hello-world");
	});

	it("should handle www vs non-www baseUrl", () => {
		const xml = '<urlset><url><loc>/page</loc></url></urlset>';

		const e1 = parseSitemapXml(xml, "https://www.example.com");
		expect(e1[0].url).toBe("https://www.example.com/page");

		const e2 = parseSitemapXml(xml, "https://example.com");
		expect(e2[0].url).toBe("https://example.com/page");
	});
});

// ─── URL to title ──────────────────────────────────────────────────────────

describe("urlToTitle", () => {
	it("should convert slug to title case", () => {
		expect(urlToTitle("https://example.com/blog/hello-world")).toBe("Hello World");
	});

	it("should handle nested paths", () => {
		expect(urlToTitle("https://example.com/case-study/my-great-case")).toBe("My Great Case");
	});

	it("should return Home for root URL", () => {
		expect(urlToTitle("https://example.com/")).toBe("Home");
		expect(urlToTitle("https://example.com")).toBe("Home");
	});

	it("should handle airflow-style paths", () => {
		expect(urlToTitle("https://airflow.apache.org/blog/airflow-survey-2025/")).toBe("Airflow Survey 2025");
	});

	it("should handle union-style paths", () => {
		expect(urlToTitle("https://web.union.ai/blog-post/introducing-flyte-2-0")).toBe("Introducing Flyte 2 0");
	});
});

// ─── Sanitize filename ─────────────────────────────────────────────────────

describe("sanitizeFilename", () => {
	it("should remove special characters", () => {
		expect(sanitizeFilename('Hello: World "Test"')).toBe("Hello World Test");
	});

	it("should collapse whitespace", () => {
		expect(sanitizeFilename("Hello   World")).toBe("Hello World");
	});

	it("should truncate long names", () => {
		const long = "A".repeat(200);
		expect(sanitizeFilename(long).length).toBeLessThanOrEqual(120);
	});

	it("should handle empty string", () => {
		expect(sanitizeFilename("")).toBe("");
	});
});

// ─── Hash ──────────────────────────────────────────────────────────────────

describe("hashContent", () => {
	it("should return consistent hash", () => {
		expect(hashContent("hello")).toBe(hashContent("hello"));
	});

	it("should return different hash for different content", () => {
		expect(hashContent("hello")).not.toBe(hashContent("world"));
	});

	it("should return 8-char hex string", () => {
		expect(hashContent("test")).toMatch(/^[0-9a-f]{8}$/);
	});
});
