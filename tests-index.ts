/**
 * tests-index.ts
 *
 *  DVB-I-tools
 *  Copyright (c) 2026, Paul Higgs
 *  BSD-2-Clause license, see LICENSE.txt file
 *
 * Writes TESTS.md, the index of the test documents (dvb-i-tools #277): for each test of test-documents.ts, its
 * validator, and each document of its directories with its description and the findings it expects.
 *
 *	node testsuite/tests-index.ts [--missing]   (npm run tests-index in dvb-i-tools)
 *
 * With --missing, it also lists the documents that have no description.
 */
import { readdirSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import process from "node:process"

import { TESTSUITE, TEST_GROUPS, VALIDATOR_NAMES, FINDING_TYPES, documentsOf, readDescription, readExpectations, type Expectations, type TestGroup } from "./documents.ts"

export const OUT = join(TESTSUITE, "TESTS.md")
const TOP = TEST_GROUPS[0].path[0]
/** the documents listed for a code: some, such as SL165, are expected by many */
const MAX_DOCUMENTS = 10

const TYPE_NAMES: Record<(typeof FINDING_TYPES)[number], string> = {
	fatals: "fatal",
	errors: "errors",
	warnings: "warnings",
	debugs: "debug",
	informationals: "information",
	suppressed: "suppressed",
}

/** the text of a table cell: on one line, with no | to end the cell and no < to start markup */
const cell = (text: string) => text.replace(/\s+/g, " ").replaceAll("|", "\\|").replaceAll("<", "&lt;")

/** the link to a file of the testsuite, from TESTS.md */
const link = (path: string) =>
	path
		.split("/")
		.map((part) => encodeURIComponent(part).replaceAll("(", "%28").replaceAll(")", "%29"))
		.join("/")

/** the anchor GitHub gives a heading */
const anchor = (heading: string) =>
	heading
		.toLowerCase()
		.replace(/[^\p{L}\p{N}\s_-]/gu, "")
		.replaceAll(" ", "-")

/** the name of a test, with the describe() blocks it is in */
const title = (group: TestGroup) => [...group.path.filter((p) => p != TOP), group.name].join(" › ")

/**
 * the findings a document expects, for its cell
 *
 * @param {Expectations|null} expected  the expectations of the document
 * @returns {string} each type with its codes, "no findings", or that it has no expectation
 */
function expectedCell(expected: Expectations | null): string {
	if (!expected) return "*no expectation*"
	const parts = FINDING_TYPES.filter((type) => expected[type]?.length).map(
		(type) => `${TYPE_NAMES[type]}: ${expected[type]!.map((e) => `\`${e.code}\`${e.count && e.count > 1 ? ` ×${e.count}` : ""}`).join(", ")}`
	)
	return parts.length ? parts.join("<br>") : "no findings"
}

/**
 * what a test does with its documents
 *
 * @param {TestGroup} group  the test
 * @returns {string} its validator and settings, on one line
 */
function settings(group: TestGroup): string {
	const parts = [`Validator: ${VALIDATOR_NAMES[group.validator]}`]
	if (group.arg) parts.push(`${group.validator == "AIT" ? "role" : "request type"}: \`${group.arg}\``)
	if (group.market) parts.push(`market: \`${group.market}\``)
	if (group.checkImages) parts.push("images checked")
	if (group.network) parts.push("retrieves the resources it refers to, when the network is available")
	if (group.tags?.length) parts.push(`tags: ${group.tags.join(", ")}`)
	return `${parts.map((p) => p[0].toUpperCase() + p.slice(1)).join(". ")}.`
}

/**
 * make the index
 *
 * @returns the text of TESTS.md, the number of documents, those without a description and those that no test runs
 */
export function testsIndex(): { text: string; documents: number; missing: string[]; untested: string[] } {
	const out: string[] = []
	const w = (line: string = "") => out.push(line)
	const missing: string[] = []
	const tested = new Set<string>()
	// the documents that expect each code
	const codes = new Map<string, Set<string>>()
	let documents = 0

	const sections: string[][] = []
	for (const group of TEST_GROUPS) {
		const section: string[] = []
		section.push(`## ${title(group)}`, "", settings(group), "")
		for (const dir of group.directories) {
			const files = documentsOf(dir)
			section.push(`### ${dir}`, "")
			if (files.length == 0) {
				section.push("The directory has no documents.", "")
				continue
			}
			section.push("| Document | Description | Expected |", "|---|---|---|")
			for (const file of files) {
				const path = `${dir}${file}`
				const description = readDescription(join(TESTSUITE, path))
				documents++
				tested.add(path)
				if (!description) missing.push(path)
				const expected = readExpectations(join(TESTSUITE, path))
				for (const type of FINDING_TYPES) for (const e of expected?.[type] ?? []) codes.set(e.code, (codes.get(e.code) ?? new Set()).add(path))
				section.push(`| [${cell(file)}](${link(path)}) | ${description ? cell(description) : "*no description*"} | ${expectedCell(expected)} |`)
			}
			section.push("")
		}
		sections.push(section)
	}

	// the documents of the test directories that no test runs
	const untested = readdirSync(TESTSUITE)
		.filter((dir) => /^test-\d+/.test(dir))
		.flatMap((dir) => documentsOf(`${dir}/`).map((file) => `${dir}/${file}`))
		.filter((path) => !tested.has(path))

	w("# The test documents")
	w()
	w(
		"Generated by `npm run tests-index` ([tests-index.ts](tests-index.ts)) from the test documents and the directories of `TEST_GROUPS` ([documents.ts](documents.ts)). Do not edit it: change the documents and run it again."
	)
	w()
	w(`${documents} documents are tested, and ${documents - missing.length} of them have a description ([dvb-i-tools #277](https://github.com/paulhiggs/dvb-i-tools/issues/277)).`)
	w()
	w("- **Description:** the `<!-- dvb-i-tools.description: … -->` comment of the document, or the `description` of its `.expect.json` file.")
	w(
		"- **Expected:** the findings the document expects, by type, from its `<!-- dvb-i-tools.expect … -->` comments or its `.expect.json` file. Each code is expected once unless a count is given, and any other finding fails the test. *No expectation* is reported as a todo."
	)
	w()
	w("## Contents")
	w()
	for (const group of TEST_GROUPS) w(`- [${title(group)}](#${anchor(title(group))}): ${group.directories.map((d) => `\`${d}\``).join(", ")}`)
	w("- [Codes](#codes): the documents that expect each finding")
	if (untested.length) w(`- [Documents that no test runs](#${anchor("Documents that no test runs")})`)
	w()
	for (const section of sections) section.forEach((line) => w(line))
	w("## Codes")
	w()
	w(`The documents that expect each finding, at most ${MAX_DOCUMENTS} of them.`)
	w()
	w("| Code | Documents |")
	w("|---|---|")
	for (const [code, paths] of [...codes].sort(([a], [b]) => a.localeCompare(b, "en", { numeric: true }))) {
		const links = [...paths].slice(0, MAX_DOCUMENTS).map((path) => `[${cell(path.slice(0, -".xml".length))}](${link(path)})`)
		w(`| \`${code}\` | ${links.join("<br>")}${paths.size > MAX_DOCUMENTS ? `<br>and ${paths.size - MAX_DOCUMENTS} more` : ""} |`)
	}
	w()
	if (untested.length) {
		w("## Documents that no test runs")
		w()
		w("These documents are in a test directory, but not in a directory of `TEST_GROUPS`.")
		w()
		for (const path of untested) w(`- [${cell(path)}](${link(path)})`)
		w()
	}

	return { text: out.join("\n"), documents, missing, untested }
}

if (import.meta.main) {
	const { text, documents, missing, untested } = testsIndex()
	writeFileSync(OUT, text, { encoding: "utf8" })
	console.log(`${OUT}: ${documents} documents, ${documents - missing.length} with a description, ${missing.length} without; ${untested.length} not tested`)
	if (process.argv.includes("--missing")) for (const path of missing) console.log(`no description: ${path}`)
}
