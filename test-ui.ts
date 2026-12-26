/**
 * test-ui.ts
 *
 *  DVB-I-tools
 *  Copyright (c) 2026, Paul Higgs
 *  BSD-2-Clause license, see LICENSE.txt file
 *
 * tests of the web pages in a browser (dvb-i-tools #276), with Playwright: the layout at a phone's and a desktop's width, the
 * theme, the compact form, the form's choices, the live view of a traversal and the filter of its results, the console
 * and the content security policy, and the accessibility of each page (WCAG 2.2 AA, with axe) in the light and the dark
 * theme. They test behaviour, not pixels, so that they give the same result on every platform.
 *
 * The validator is created in-process on an ephemeral port, as in test-app.ts, with a local server of the documents that a
 * traversal requests. The browsers are those of UI_BROWSERS (a comma-separated list of chromium, firefox and webkit), or
 * all three. A browser that is not installed is skipped, with the command that installs it.
 */
import { test, describe, before, after } from "node:test"
import assert from "node:assert/strict"
import { createServer, type Server } from "node:http"
import type { AddressInfo } from "node:net"
import { setTimeout as sleep } from "node:timers/promises"

import { chromium, firefox, webkit, type Browser, type BrowserContext, type BrowserContextOptions, type BrowserType, type Page } from "playwright"
import { AxeBuilder } from "@axe-core/playwright"

import { loadConfig } from "../lib/config.ts"
import { createServices } from "../lib/services.ts"
import { createApp } from "../lib/app.ts"
import { Default_SLEPR } from "../lib/server_root.ts"
import { configureFetchPolicy } from "dvb-i-validator/internal/safe_fetch.ts"

// the command line options as all-in-one.ts gives them by default, with traversal, so that the form has the live view
const options = {
	nosl: false,
	nopl: false,
	nocg: false,
	noslr: false,
	noait: false,
	noimage: false,
	nocsr: false,
	CSRfile: Default_SLEPR.file,
	urls: false,
	SLRmode: "default",
	workers: 0,
	port: 0,
	sport: 0,
	allow_traversal: true,
	spam_blocker: false,
}

const BROWSERS: Record<string, BrowserType> = { chromium, firefox, webkit }
const chosen = (process.env.UI_BROWSERS ?? Object.keys(BROWSERS).join(","))
	.split(",")
	.map((name) => name.trim())
	.filter((name) => name)
for (const name of chosen) if (!(name in BROWSERS)) throw new Error(`UI_BROWSERS: unknown browser ${JSON.stringify(name)}, expected chromium, firefox or webkit`)

const PHONE = { width: 375, height: 800 }
const DESKTOP = { width: 1024, height: 800 }
const PAGES = ["/check", "/stats", "/langs", "/markets"]

// a service list with no services, whose path gives the standard version of the list (A177r8 clause 4.6.1.2)
const serviceList = (n: number) => `<?xml version="1.0" encoding="UTF-8"?>
<ServiceList id="tag:dvb.org,2026:ui-${n}" version="1" xml:lang="en" xmlns="urn:dvb:metadata:servicediscovery:2026" xmlns:dt="urn:dvb:metadata:servicediscovery-types:2026" xmlns:tva="urn:tva:metadata:2027">
	<StandardVersion>urn:dvb:metadata:dvbi:standardversion:8</StandardVersion>
	<Name>UI test ${n}</Name>
	<ProviderName>Regression Test</ProviderName>
</ServiceList>`

// a registry response that offers the service lists, so that a traversal validates each of them
const LISTS = 3
const offering = (n: number, url: string) => `
		<slr:ServiceListOffering regulatorListFlag="false">
			<dt:ServiceListName>UI test ${n}</dt:ServiceListName>
			<dt:ServiceListURI contentType="application/xml"><dt:URI>${url}</dt:URI></dt:ServiceListURI>
			<dt:Delivery><dt:DASHDelivery/></dt:Delivery>
			<dt:ServiceListId>tag:dvb.org,2026:ui-${n}</dt:ServiceListId>
		</slr:ServiceListOffering>`
const registry = (base: string) => `<?xml version="1.0" encoding="UTF-8"?>
<slr:ServiceListEntryPoints xml:lang="en" xmlns:slr="urn:dvb:metadata:servicelistdiscovery:2026" xmlns:dt="urn:dvb:metadata:servicediscovery-types:2026" xmlns:mpeg7="urn:tva:mpeg7:2008">
	<slr:ServiceListRegistryEntity regulatorFlag="false"><slr:Name>Regression Test</slr:Name></slr:ServiceListRegistryEntity>
	<slr:ProviderOffering>
		<slr:Provider><slr:Name>Regression Test</slr:Name></slr:Provider>${Array.from({ length: LISTS }, (_, i) => offering(i + 1, `${base}/v8/sl${i + 1}.xml`)).join("")}
	</slr:ProviderOffering>
</slr:ServiceListEntryPoints>`

// the errors of a page: messages to the console, uncaught exceptions and content security policy violations
type PageErrors = string[]
async function watch(page: Page): Promise<PageErrors> {
	const errors: PageErrors = []
	page.on("console", (message) => {
		if (message.type() == "error") errors.push(`console: ${message.text()}`)
	})
	page.on("pageerror", (error) => errors.push(`exception: ${error.message}`))
	await page.exposeFunction("reportViolation", (text: string) => errors.push(`content security policy: ${text}`))
	await page.addInitScript(() =>
		document.addEventListener("securitypolicyviolation", (e) =>
			(window as unknown as { reportViolation: (text: string) => void }).reportViolation(`${e.violatedDirective} ${e.blockedURI}`)
		)
	)
	return errors
}

// whether the page is wider than its window, which a phone shows as a horizontal scroll
const horizontalOverflow = (page: Page) => page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)

// the background colour of the page body, which the theme sets
const background = (page: Page) => page.evaluate(() => getComputedStyle(document.body).backgroundColor)
const isDark = (colour: string) => {
	const [r, g, b] = (colour.match(/\d+(\.\d+)?/g) ?? []).map(Number)
	return 0.2126 * r + 0.7152 * g + 0.0722 * b < 128
}

// whether an element is shown
const shown = (page: Page, selector: string) => page.locator(selector).first().isVisible()

// a choice of a row of buttons, whose radio input is inside its label
const choose = (page: Page, name: string, value: string) => page.locator(`label:has(> input[name="${name}"][value="${value}"])`).click()

describe("Web pages in a browser", () => {
	let validator: Server, documents: Server
	let base = "",
		docs = ""
	// the paths that the document server was asked for
	const requested: string[] = []

	before(async () => {
		configureFetchPolicy({ allowPrivateAddresses: true })
		const config = loadConfig(options)
		validator = createServer(createApp(config, createServices(config)))
		await new Promise<void>((resolve) => validator.listen(0, "127.0.0.1", resolve))
		base = `http://127.0.0.1:${(validator.address() as AddressInfo).port}`
		documents = createServer(async (req, res) => {
			const path = req.url ?? ""
			requested.push(path)
			const list = path.match(/^\/v8\/sl(\d+)\.xml$/)
			if (path == "/slr.xml") res.writeHead(200, { "Content-Type": "application/xml" }).end(registry(docs))
			else if (list) {
				await sleep(600 * Number(list[1])) // one after another, so that the live view shows each list being finished
				res.writeHead(200, { "Content-Type": "application/xml" }).end(serviceList(Number(list[1])))
			} else res.writeHead(404).end()
		})
		await new Promise<void>((resolve) => documents.listen(0, "127.0.0.1", resolve))
		docs = `http://127.0.0.1:${(documents.address() as AddressInfo).port}`
	})
	after(() => {
		for (const server of [validator, documents]) {
			server.closeAllConnections()
			server.close()
		}
		configureFetchPolicy({ allowPrivateAddresses: false })
	})

	for (const name of chosen) {
		describe(name, () => {
			let browser: Browser | undefined
			let missing = ""
			before(async () => {
				try {
					browser = await BROWSERS[name].launch()
				} catch (error) {
					missing = `${name} is not available (npx playwright install ${name}): ${(error as Error).message.split("\n")[0]}`
				}
			})
			after(async () => await browser?.close())

			// a new context and page for a test, whose errors are checked when it is closed
			async function open(t: { skip: (message: string) => void }, contextOptions: BrowserContextOptions = {}) {
				if (!browser) {
					t.skip(missing)
					return undefined
				}
				const context = await browser.newContext({ viewport: DESKTOP, ...contextOptions })
				const page = await context.newPage()
				const errors = await watch(page)
				return { context, page, errors }
			}
			const close = async (context: BrowserContext, errors: PageErrors) => {
				await context.close()
				assert.deepEqual(errors, [], "no console errors, exceptions or content security policy violations")
			}

			// validates the registry response with traversal, which the form shows in the live view, then replaces with its results
			async function traverse(page: Page, beforeSending?: () => Promise<void>) {
				await page.goto(base + "/check")
				await choose(page, "testtype", "slr")
				await choose(page, "doclocation", "url")
				await page.fill("#XMLurl", `${docs}/slr.xml`)
				const more = page.locator("#more-options")
				if (!(await more.evaluate((d) => (d as HTMLDetailsElement).open))) await more.locator("summary").click()
				await page.locator("#cbTraverse").check()
				await beforeSending?.()
				await page.click("#validate")
				await page.locator("#trav").waitFor({ timeout: 60000 })
			}

			describe("layout", () => {
				for (const [width, viewport] of [
					["phone", PHONE],
					["desktop", DESKTOP],
				] as const) {
					for (const path of PAGES)
						test(`${path} has no horizontal scroll on a ${width} (${viewport.width} px)`, async (t) => {
							const opened = await open(t, { viewport })
							if (!opened) return
							await opened.page.goto(base + path)
							assert.equal(await horizontalOverflow(opened.page), 0, "the page is no wider than the window")
							await close(opened.context, opened.errors)
						})
					test(`the results of a traversal have no horizontal scroll on a ${width} (${viewport.width} px)`, async (t) => {
						const opened = await open(t, { viewport })
						if (!opened) return
						await traverse(opened.page)
						assert.equal(await horizontalOverflow(opened.page), 0, "the page is no wider than the window")
						await close(opened.context, opened.errors)
					})
				}
				test("a table wider than its panel scrolls, and can then be reached by keyboard", async (t) => {
					const opened = await open(t, { viewport: PHONE })
					if (!opened) return
					const { page } = opened
					await page.goto(base + "/markets")
					const regions = () =>
						page.$$eval(".scroll", (all) =>
							all.map((s) => ({ overflows: s.scrollWidth > s.clientWidth, focusable: s.getAttribute("tabindex") == "0", named: !!s.getAttribute("aria-label") }))
						)
					const narrow = await regions()
					assert.ok(
						narrow.some((r) => r.overflows),
						"a table of /markets is wider than a phone"
					)
					assert.ok(
						narrow.every((r) => r.focusable == r.overflows && r.named == r.overflows),
						"only the tables that overflow are focusable regions, with a name"
					)
					await page.setViewportSize({ width: 1600, height: 800 })
					await page.waitForFunction(() => [...document.querySelectorAll(".scroll")].every((s) => s.scrollWidth > s.clientWidth == s.hasAttribute("tabindex")))
					assert.ok(
						(await regions()).some((r) => !r.overflows && !r.focusable),
						"a table that fits again is no longer a tab stop"
					)
					await close(opened.context, opened.errors)
				})
			})

			describe("theme (#275)", () => {
				test("System follows the browser's colour scheme", async (t) => {
					for (const colorScheme of ["light", "dark"] as const) {
						const opened = await open(t, { colorScheme })
						if (!opened) return
						await opened.page.goto(base + "/check")
						assert.equal(await opened.page.inputValue("#theme"), "system")
						assert.equal(isDark(await background(opened.page)), colorScheme == "dark", `the page is ${colorScheme}`)
						await close(opened.context, opened.errors)
					}
				})
				test("a chosen theme overrides the colour scheme, and is kept", async (t) => {
					const opened = await open(t, { colorScheme: "light" })
					if (!opened) return
					const { page } = opened
					await page.goto(base + "/check")
					await page.selectOption("#theme", "dark")
					assert.ok(isDark(await background(page)), "dark is shown at once")
					await page.goto(base + "/stats")
					assert.equal(await page.inputValue("#theme"), "dark", "the choice is kept on another page")
					assert.ok(isDark(await background(page)), "and applied")
					await page.selectOption("#theme", "system")
					assert.ok(!isDark(await background(page)), "System follows the light colour scheme again")
					await close(opened.context, opened.errors)
				})
				test("a change of theme is applied to the other open pages", async (t) => {
					const opened = await open(t, { colorScheme: "light" })
					if (!opened) return
					const other = await opened.context.newPage()
					await opened.page.goto(base + "/check")
					await other.goto(base + "/markets")
					await opened.page.selectOption("#theme", "dark")
					await other.waitForFunction(() => document.documentElement.dataset.theme == "dark")
					assert.equal(await other.inputValue("#theme"), "dark")
					await close(opened.context, opened.errors)
				})
				test("the choice is only shown with JavaScript", async (t) => {
					const opened = await open(t, { javaScriptEnabled: false, colorScheme: "dark" })
					if (!opened) return
					await opened.page.goto(base + "/check")
					assert.ok(!(await shown(opened.page, ".theme")), "the choice is hidden")
					assert.ok(isDark(await background(opened.page)), "the page follows the colour scheme")
					await close(opened.context, opened.errors)
				})
			})

			describe("compact form (#275)", () => {
				test("More options is folded on a narrow screen and open on a wide one", async (t) => {
					const opened = await open(t, { viewport: PHONE })
					if (!opened) return
					const { page } = opened
					const open_ = () => page.locator("#more-options").evaluate((d) => (d as HTMLDetailsElement).open)
					await page.goto(base + "/check")
					assert.equal(await open_(), false, "folded at 375 px")
					assert.ok(await shown(page, "#more-options > summary"), "with its summary")
					await page.setViewportSize(DESKTOP)
					await page.waitForFunction(() => (document.getElementById("more-options") as HTMLDetailsElement).open)
					assert.ok(!(await shown(page, "#more-options > summary")), "open, without its summary, at 1024 px")
					await page.setViewportSize(PHONE)
					await page.waitForFunction(() => !(document.getElementById("more-options") as HTMLDetailsElement).open)
					await close(opened.context, opened.errors)
				})
			})

			describe("form choices", () => {
				test("File or URL shows its field", async (t) => {
					const opened = await open(t)
					if (!opened) return
					const { page } = opened
					await page.goto(base + "/check")
					await choose(page, "doclocation", "url")
					assert.ok((await shown(page, "#XMLurl")) && !(await shown(page, "#XMLfile")), "URL")
					await choose(page, "doclocation", "file")
					assert.ok(!(await shown(page, "#XMLurl")) && (await shown(page, "#XMLfile")), "File")
					await close(opened.context, opened.errors)
				})
				test("each document type shows its options", async (t) => {
					const opened = await open(t)
					if (!opened) return
					const { page } = opened
					await page.goto(base + "/check")
					const groups = async () => ({
						traverse: await shown(page, ".sl-options"),
						market: await shown(page, ".market-options"),
						cgType: await shown(page, ".cg-type"),
						aitRole: await shown(page, ".ait-role"),
						image: await shown(page, ".image-options"),
					})
					const expected = {
						sl: { traverse: true, market: true, cgType: false, aitRole: false, image: false },
						slr: { traverse: true, market: true, cgType: false, aitRole: false, image: false },
						cg: { traverse: false, market: false, cgType: true, aitRole: false, image: false },
						pl: { traverse: false, market: false, cgType: false, aitRole: false, image: false },
						ait: { traverse: false, market: false, cgType: false, aitRole: true, image: false },
						image: { traverse: false, market: true, cgType: false, aitRole: false, image: true },
					}
					for (const [type, groupsShown] of Object.entries(expected)) {
						await choose(page, "testtype", type)
						assert.deepEqual(await groups(), groupsShown, type)
					}
					await close(opened.context, opened.errors)
				})
				test("the User-Agent revisions are those of the market", async (t) => {
					const opened = await open(t)
					if (!opened) return
					const { page } = opened
					await page.goto(base + "/check")
					await choose(page, "testtype", "sl")
					const offered = () => page.$$eval("#uaRevision option", (all) => all.filter((o) => !(o as HTMLOptionElement).disabled).map((o) => (o as HTMLOptionElement).value))
					const markets = JSON.parse((await page.getAttribute("#uaRevision", "data-markets")) ?? "{}") as Record<string, { revisions: string[]; default: string }>
					for (const market of ["IT", "DE", "none"]) {
						await choose(page, "market", market)
						assert.deepEqual((await offered()).sort(), [...markets[market].revisions].sort(), market)
						assert.ok(markets[market].revisions.includes(await page.inputValue("#uaRevision")), `a revision of ${market} is chosen`)
					}
					assert.ok(markets.IT.revisions.length < markets.none.revisions.length, "a market offers fewer revisions than no market")
					await close(opened.context, opened.errors)
				})
			})

			describe("traversal", () => {
				test("the live view adds the documents as they are validated, then shows the results", async (t) => {
					const opened = await open(t)
					if (!opened) return
					const { page } = opened
					// the rows of the live view and how many of them were finished, recorded as they change, as the results replace it.
					// A row is added when its document is requested, and shows its result when it has been validated
					await traverse(page, () =>
						page.evaluate(() => {
							const seen: string[] = []
							;(window as unknown as { liveRows: string[] }).liveRows = seen
							new MutationObserver(() => {
								const rows = document.querySelectorAll(".live-rows tr")
								if (!rows.length) return
								const state = `${[...rows].filter((row) => !row.querySelector(".pending")).length}/${rows.length}`
								if (state != seen.at(-1)) seen.push(state)
							}).observe(document.getElementById("results")!, { childList: true, subtree: true })
						})
					)
					const seen = await page.evaluate(() => (window as unknown as { liveRows: string[] }).liveRows)
					const finished = seen.map((state) => Number(state.split("/")[0]))
					assert.ok(
						finished.some((n) => n > 0 && n < LISTS),
						`the live view showed some documents finished while others were being validated (finished/rows: ${seen.join(", ")})`
					)
					assert.ok(
						finished.every((n, i) => i == 0 || n >= finished[i - 1]),
						`a finished document stays finished (${seen.join(", ")})`
					)
					assert.ok(!(await page.locator(".live-rows").count()), "the results replace the live view")
					assert.equal(await page.locator("#trav tbody tr").count(), LISTS, "the results list each traversed document")
					assert.equal(await page.textContent("#validate"), "Validate", "the form can be sent again")
					await close(opened.context, opened.errors)
				})
				test("the filter shows the traversed documents with each result", async (t) => {
					const opened = await open(t)
					if (!opened) return
					const { page } = opened
					await traverse(page)
					const visible = () => page.locator("#trav tbody tr:visible").count()
					assert.ok(await shown(page, ".filters"), "the filter is shown with JavaScript")
					const all = await visible()
					assert.equal(all, LISTS, "All shows every document")
					for (const [show, severities] of Object.entries({ error: ["s-error", "s-fatal"], warn: ["s-warn"], info: ["s-info"], ok: ["s-ok"] })) {
						await page.click(`.filters button[data-show="${show}"]`)
						assert.equal(await page.getAttribute(`.filters button[data-show="${show}"]`, "aria-pressed"), "true", `${show} is pressed`)
						const expected = await page
							.locator("#trav tbody tr")
							.evaluateAll((all, classes) => all.filter((tr) => classes.some((c) => tr.classList.contains(c))).length, severities)
						assert.equal(await visible(), expected, `${show} shows only its documents`)
					}
					await page.click('.filters button[data-show="all"]')
					assert.equal(await visible(), all, "All shows them again")
					await close(opened.context, opened.errors)
				})
			})

			describe("accessibility (WCAG 2.2 AA)", () => {
				const WCAG = ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"]
				const violations = async (page: Page) =>
					(await new AxeBuilder({ page }).withTags(WCAG).analyze()).violations.map(
						(v) =>
							`${v.id} (${v.impact}): ${v.help}, at ${v.nodes
								.map((n) => n.target.join(" "))
								.slice(0, 5)
								.join(", ")}${v.nodes.length > 5 ? ` and ${v.nodes.length - 5} more` : ""}`
					)
				// at both widths, as a table that is wider than a phone scrolls within its panel, which must then be reachable by keyboard
				const noViolations = async (page: Page) => {
					const found = await violations(page)
					assert.deepEqual(found, [], found.join("\n"))
				}
				for (const [width, viewport] of [
					["phone", PHONE],
					["desktop", DESKTOP],
				] as const) {
					for (const colorScheme of ["light", "dark"] as const) {
						for (const path of PAGES)
							test(`${path} in the ${colorScheme} theme on a ${width}`, async (t) => {
								const opened = await open(t, { colorScheme, viewport })
								if (!opened) return
								await opened.page.goto(base + path)
								await noViolations(opened.page)
								await close(opened.context, opened.errors)
							})
						test(`the results of a traversal in the ${colorScheme} theme on a ${width}`, async (t) => {
							const opened = await open(t, { colorScheme, viewport })
							if (!opened) return
							await traverse(opened.page)
							await noViolations(opened.page)
							await close(opened.context, opened.errors)
						})
					}
				}
			})
		})
	}
})
