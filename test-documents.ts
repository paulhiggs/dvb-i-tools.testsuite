/**
 * test-documents.ts
 *
 *  DVB-I-tools
 *  Copyright (c) 2026, Paul Higgs
 *  BSD-2-Clause license, see LICENSE.txt file
 *
 * Validates each test document with the validator of its directory (TEST_GROUPS, in documents.ts), and compares the
 * findings with those it expects. Each test gives the document's description (dvb-i-tools #277).
 */
import { test, describe, type TestContext } from "node:test"

import { readFileSync } from "fs"
import { join } from "path"

import fetchS from "sync-fetch"

import { xmlRegisterFsInputProviders } from "libxml2-wasm/lib/nodejs.mjs"
xmlRegisterFsInputProviders()

import { HasProperty } from "dvb-i-common/internal/utils.ts"

import ErrorList from "dvb-i-validator/internal/error_list.ts"

import ServiceListCheck from "dvb-i-validator/internal/sl_check.ts"
const sl_check = new ServiceListCheck({ useURLs: false, async: false, verbose: false })

import PlaylistCheck from "dvb-i-validator/internal/playlist_check.ts"
const pl_check = new PlaylistCheck({ useURLs: false, async: false, verbose: false })

import ContentGuideCheck from "dvb-i-validator/internal/cg_check.ts"
const cg_check = new ContentGuideCheck({ useURLs: false, async: false, verbose: false })

import ServiceListRegistryCheck from "dvb-i-validator/internal/slr_check.ts"
const slr_check = new ServiceListRegistryCheck({ useURLs: false, async: false, verbose: false })

import XmlAitCheck from "dvb-i-validator/internal/ait_check.ts"
const ait_check = new XmlAitCheck({ useURLs: false, async: false, verbose: false })

import { TESTSUITE, TEST_GROUPS, documentsOf, readExpectations, checkExpectationComments, readDescription, type ErrorCardinality, type TestGroup } from "./documents.ts"
import { OUT, testsIndex } from "./tests-index.ts"

// the markets of the testsuite (dvb-i-tools #119), as well as those of markets.json. Their documents are in
// test-016/<market id>/
import { addMarkets, parseMarkets } from "dvb-i-validator/internal/markets.ts"
import { configureFetchPolicy } from "dvb-i-validator/internal/safe_fetch.ts"
const testMarkets = join(TESTSUITE, "res", "markets-test.json")
addMarkets(parseMarkets(readFileSync(testMarkets, { encoding: "utf8" }), testMarkets))

const PASS = "pass",
	FAIL = "fail",
	UNTESTED = "untested"

function matches(expect_list: ErrorCardinality[] | undefined, actual_list: ErrorCardinality[] | undefined, category: string): string[] {
	const rc: string[] = []
	if (!expect_list && !actual_list) return rc
	expect_list?.forEach((item) => {
		if (!HasProperty(item, "count")) item.count = 1
		const actual_count = actual_list?.filter((e) => e.code == item.code).length
		if (actual_count != item.count) rc.push(`expected ${item.count} occurrences of ${category} code ${item.code}, but found ${actual_count}`)
	})
	actual_list?.forEach((item) => {
		if (!expect_list?.find((e) => e.code == item.code)) rc.push(`unexpected ${category} code ${item.code} found in actual list`)
	})
	return rc
}

function checkResults(errs: ErrorList, testFilename: string): string {
	const expectedResults = readExpectations(testFilename)
	if (!expectedResults) return UNTESTED

	const issues = matches(expectedResults.fatals, errs.fatals, "fatal")
		.concat(matches(expectedResults.errors, errs.errors, "error"))
		.concat(matches(expectedResults.warnings, errs.warnings, "warning"))
		.concat(matches(expectedResults.debugs, errs.debugs, "debug"))
		.concat(matches(expectedResults.informationals, errs.informationals, "informational"))
		.concat(matches(expectedResults.suppressed, errs.suppressed, "suppressed"))
	if (issues.length == 0) return PASS

	delete errs.markupXML
	console.log(`test ${testFilename} failed`)
	console.dir(errs, { depth: null })
	return FAIL
}

type test_result = {
	result: string
	errs: ErrorList
}

/**
 * validate a document with the validator of its group
 *
 * @param {TestGroup} group         the test whose directory the document is in
 * @param {string}    testFilename  the path of the document
 * @returns {Promise<test_result>}  the findings, and how they compare with those expected
 */
async function validate(group: TestGroup, testFilename: string): Promise<test_result> {
	const errs = new ErrorList()
	// the bytes of the document, which the validator reads in the encoding XML gives them (issue #294)
	const text = readFileSync(testFilename)
	// the market's options are only given to a market's documents
	const options = { report_schema_version: false, ...(group.market ? { market: group.market } : {}) }
	// with checkImages, the images are checked too, as the server does: the documents of the market have only inline images
	if (group.checkImages) configureFetchPolicy({ checkImages: true })
	try {
		switch (group.validator) {
			case "SL":
				await sl_check.doValidateServiceList(text, errs, options)
				break
			case "SLR":
				await slr_check.doValidateServiceListRegistry(text, errs, options)
				break
			case "PL":
				await pl_check.doValidatePlaylist(text, errs, options)
				break
			case "CG":
				if (group.arg) await cg_check.doValidateContentGuide(text, group.arg, errs, options)
				break
			case "AIT":
				// the role of the XML AIT: linked, deeplink or template
				await ait_check.doValidateXmlAit(text, group.arg, errs, options)
				break
		}
	} finally {
		if (group.checkImages) configureFetchPolicy({ checkImages: false })
	}
	return { result: checkResults(errs, testFilename), errs }
}

/**
 * declare a test of each document of a group's directories
 *
 * @param {test.TestContext} parentTest  the test of the group
 * @param {TestGroup}        group       the directories and their validator
 * @param {boolean}          skip        the network is needed and not available
 */
function testIt(parentTest: test.TestContext, group: TestGroup, skip: boolean = false) {
	group.directories.forEach((dir) => {
		parentTest.test(dir, (t) => {
			const files = documentsOf(dir)
			if (files.length == 0) {
				t.skip(`directory ${join(TESTSUITE, dir)} does not exist`)
				return
			}
			files.forEach((file) => {
				test(`${file}`, async (t) => {
					if (skip) {
						t.skip(`skipped: network not available!`)
						return
					}
					const path = join(TESTSUITE, dir, file)
					const description = readDescription(path)
					if (description) t.diagnostic(description)
					else t.assert.fail(`src: ${join(dir, file)} has no description (dvb-i-tools #277)`)
					const problem = checkExpectationComments(path)
					if (problem) t.assert.fail(`src: ${join(dir, file)} ${problem}`)

					configureFetchPolicy({ retrieveReferencedResources: !!group.network })
					let testResult: test_result
					try {
						testResult = await validate(group, path)
					} finally {
						configureFetchPolicy({ retrieveReferencedResources: true })
					}
					if (testResult.result == UNTESTED) t.todo(`todo: no expectation! ${testResult.errs.compactSummary()}`)
					else t.assert.equal(testResult.result, PASS, `src: ${join(dir, file)}${description ? ` (${description})` : ""} ~~ ${testResult.errs.compactSummary()}`)
				})
			})
		})
	})
}

/**
 * whether the network is available for a group that retrieves resources
 *
 * @param {string} checkpoint  a URL that the group's documents depend on
 * @returns {boolean} true when it can be retrieved
 */
function networkAvailable(checkpoint: string): boolean {
	try {
		return fetchS(checkpoint, { timeout: 1000 }).ok
	} catch {
		// the checkpoint is not reachable: the tests that need the network are skipped
		return false
	}
}

/**
 * declare the tests of the groups, and the describe() blocks they are in, in the order of TEST_GROUPS
 *
 * @param {TestGroup[]} groups  the groups inside the current block
 * @param {number}      depth   the number of blocks the current one is inside
 */
function declare(groups: TestGroup[], depth: number) {
	const blocks = new Set<string>()
	for (const group of groups) {
		if (group.path.length == depth)
			// {tags: ['']} - see https://nodejs.org/api/test.html#test-tags and https://nodejs.org/api/cli.html#--experimental-test-tag-filterexpr
			test(group.name, { tags: group.tags }, (t) => testIt(t, group, group.network ? !networkAvailable(group.network) : false))
		else if (!blocks.has(group.path[depth])) {
			const block = group.path[depth]
			blocks.add(block)
			describe(block, () =>
				declare(
					groups.filter((g) => g.path.length > depth && g.path[depth] == block),
					depth + 1
				)
			)
		}
	}
}
declare(TEST_GROUPS, 0)

// the index is made from the documents, so a change to them needs it to be made again (dvb-i-tools #277). Git may check
// it out with CRLF line endings
test("TESTS.md is up to date", (t: TestContext) => {
	const committed = readFileSync(OUT, { encoding: "utf8" }).replaceAll("\r\n", "\n")
	t.assert.ok(committed == testsIndex().text, "testsuite/TESTS.md is not up to date with the test documents: run npm run tests-index")
})
