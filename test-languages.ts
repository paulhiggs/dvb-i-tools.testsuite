/**
 * test-languages.ts
 *
 *  DVB-I-tools
 *  Copyright (c) 2026, Paul Higgs
 *  BSD-2-Clause license, see LICENSE.txt file
 *
 */
import { test, describe } from "node:test"

import { BCP47_Language_Tag } from "dvb-i-common/internal/pattern_checks.ts"
import { LoadLanguages } from "dvb-i-common"

function expression_test(parentTest: test.TestContext, re: RegExp, input: string, expected: boolean, skip: boolean = false) {
	if (skip) parentTest.skip(`skip "${input}"`)
	else
		parentTest.test(`"${input}"`, (t) => {
			t.assert.equal(re.test(input), expected)
		})
}

type RegExpGroups = Record<string, string>
function expression_test_groups(parentTest: test.TestContext, re: RegExp, input: string, expectFn: (groups: RegExpGroups) => boolean, skip: boolean = false) {
	if (skip) parentTest.skip(`skip "${input}"`)
	else
		parentTest.test(`"${input}"`, (t) => {
			const res = input.match(re)
			if (res && res.groups) t.assert.equal(expectFn(res.groups), true)
		})
}

describe("Languages", () => {
	test("Simple", (t) => {
		// a tag is well formed in any case (RFC 5646 clause 2.1.1, dvb-i-tools #375), as ValidateLanguage() tests it
		const re = new RegExp(`^${BCP47_Language_Tag}$`, "i")

		expression_test(t, re, "", false)

		expression_test(t, re, "eng", true)
		expression_test(t, re, "english", true)
		expression_test(t, re, "engl!sh", false)

		expression_test(t, re, "zh-Hant-CN-x-private1-private2", true)
		expression_test(t, re, "zh-Hant-CN-x-private1", true)
		expression_test(t, re, "zh-Hant-CN", true)
		expression_test(t, re, "zh-Hant", true)
		expression_test(t, re, "zh-hant", true)
		expression_test(t, re, "ZH-HANT-cn", true)
		expression_test(t, re, "zh", true)

		expression_test(t, re, "zh-Hant-CN-x-", false)
		expression_test(t, re, "zh-Hant-CN-x", false)
		expression_test(t, re, "zh-", false)
		expression_test(t, re, "zh-ziang", true)

		expression_test(t, re, "de", true)
		expression_test(t, re, "de-CH", true)
		expression_test(t, re, "de-AT", true)
		expression_test(t, re, "de-at", true)
		expression_test(t, re, "DE-AT", true)
		expression_test(t, re, "I-KLINGON", true)
		expression_test(t, re, "de-CH-1901", true)
		expression_test(t, re, "es-419", true)
		expression_test(t, re, "es-4192", true)
		expression_test(t, re, "es-41", false)
		expression_test(t, re, "es-90210", false)
		expression_test(t, re, "sl-IT-nedis", true)
		expression_test(t, re, "en-US-boont", true)
		expression_test(t, re, "mn-Cyrl-MN", true)
		expression_test(t, re, "x-fr-CH", true)
		expression_test(t, re, "en-GB-boont-r-extended-sequence-x-private", true)
		expression_test(t, re, "sr-Cyrl", true)
		expression_test(t, re, "sr-Latn", true)
		expression_test(t, re, "hy-Latn-IT-arevela", true)
		expression_test(t, re, "zh-TW", true)
	})

	test("Groups", (t) => {
		const re = new RegExp(`^${BCP47_Language_Tag}$`, "i")

		const should_fail = (res: unknown | null) => res == null

		function match(t: test.TestContext, result: Record<string, string>, expect: Record<string, string>) {
			for (const resProperty in result) t.assert.strictEqual(result[resProperty], expect[resProperty], `mismatch "${resProperty}"`)
			for (const expectProperty in expect) t.assert.strictEqual(result[expectProperty], expect[expectProperty], `mismatch "${expectProperty}"`)
			return true
		}

		expression_test_groups(t, re, "", should_fail)

		expression_test_groups(t, re, "eng", (res: RegExpGroups) => match(t, res, { language: "eng" }))

		expression_test_groups(t, re, "english", (res: RegExpGroups) => match(t, res, { language: "english" }))

		expression_test_groups(t, re, "engl!sh", should_fail)

		expression_test_groups(t, re, "zh-Hant-CN-x-private1-private2", (res: RegExpGroups) =>
			match(t, res, { language: "zh", script: "Hant", region: "CN", privateUse2: "x-private1-private2" })
		)

		expression_test_groups(t, re, "zh-Hant-CN-x-private1", (res: RegExpGroups) => match(t, res, { language: "zh", script: "Hant", region: "CN", privateUse2: "x-private1" }))

		expression_test_groups(t, re, "zh-Hant-CN", (res: RegExpGroups) => match(t, res, { language: "zh", script: "Hant", region: "CN" }))

		expression_test_groups(t, re, "zh-Hant", (res: RegExpGroups) => match(t, res, { language: "zh", script: "Hant" }))

		expression_test_groups(t, re, "zh-hant", (res: RegExpGroups) => match(t, res, { language: "zh", script: "hant" }))

		expression_test_groups(t, re, "de-at", (res: RegExpGroups) => match(t, res, { language: "de", region: "at" }))

		expression_test_groups(t, re, "zh", (res: RegExpGroups) => match(t, res, { language: "zh" }))

		expression_test_groups(t, re, "zh-Hant-CN-x-", should_fail)

		expression_test_groups(t, re, "zh-Hant-CN-x", should_fail)

		expression_test_groups(t, re, "zh-", should_fail)

		expression_test_groups(t, re, "zh-ziang", (res: RegExpGroups) => match(t, res, { language: "zh", variant: "ziang" }))

		expression_test_groups(t, re, "de", (res: RegExpGroups) => match(t, res, { language: "de" }))
		expression_test_groups(t, re, "de-CH", (res: RegExpGroups) => match(t, res, { language: "de", region: "CH" }))
		expression_test_groups(t, re, "de-CH-1901", (res: RegExpGroups) => match(t, res, { language: "de", region: "CH", variant: "1901" }))

		expression_test_groups(t, re, "es-419", (res: RegExpGroups) => match(t, res, { language: "es", region: "419" }))
		expression_test_groups(t, re, "es-4192", (res: RegExpGroups) => match(t, res, { language: "es", variant: "4192" }))
		expression_test_groups(t, re, "es-41", should_fail)
		expression_test_groups(t, re, "es-90210", should_fail)

		expression_test_groups(t, re, "sl-IT-nedis", (res: RegExpGroups) => match(t, res, { language: "sl", region: "IT", variant: "nedis" }))
		expression_test_groups(t, re, "sl-IT-nedi", should_fail)

		expression_test_groups(t, re, "en-US-boont", (res: RegExpGroups) => match(t, res, { language: "en", region: "US", variant: "boont" }))

		expression_test_groups(t, re, "mn-Cyrl-MN", (res: RegExpGroups) => match(t, res, { language: "mn", script: "Cyrl", region: "MN" }))
		expression_test_groups(t, re, "mn-cyrl-MN", (res: RegExpGroups) => match(t, res, { language: "mn", script: "cyrl", region: "MN" }))

		expression_test_groups(t, re, "x-fr-CH", (res: RegExpGroups) => match(t, res, { privateUse1: "x-fr-CH" }))

		expression_test_groups(t, re, "en-GB-boont-r-extended-sequence-x-private", (res: RegExpGroups) =>
			match(t, res, { language: "en", region: "GB", variant: "boont", extension: "r-extended-sequence", privateUse2: "x-private" })
		)

		expression_test_groups(t, re, "sr-Cyrl", (res: RegExpGroups) => match(t, res, { language: "sr", script: "Cyrl" }))
		expression_test_groups(t, re, "sr-Latn", (res: RegExpGroups) => match(t, res, { language: "sr", script: "Latn" }))
		expression_test_groups(t, re, "hy-Latn-IT-arevela", (res: RegExpGroups) => match(t, res, { language: "hy", script: "Latn", region: "IT", variant: "arevela" }))
		expression_test_groups(t, re, "zh-TW", (res: RegExpGroups) => match(t, res, { language: "zh", region: "TW" }))
	})
})

// the language tags checked against the IANA Language Subtag Registry of the repository (dvb-i-tools #375)
describe("IANA Language Subtag Registry", () => {
	const languages = LoadLanguages({ useURLs: false, async: false, verbose: false })
	// each finding as kind:type:subtag, with ->preferred or [prefixes]
	const summary = (tag: string): string[] =>
		languages.checkTag(tag).findings.map((f) => `${f.kind}:${f.type}:${f.subtag}${f.preferred ? `->${f.preferred}` : ""}${f.prefixes ? `[${f.prefixes.join(",")}]` : ""}`)
	const valid = (t: test.TestContext, tags: string[]) => {
		for (const tag of tags)
			t.test(tag, (s) => {
				const check = languages.checkTag(tag)
				s.assert.equal(check.wellFormed, true)
				s.assert.equal(check.valid, true)
				s.assert.deepEqual(summary(tag), [])
			})
	}

	test("valid tags with no findings", (t) =>
		valid(t, [
			"en",
			"de",
			"qaa",
			"qtz",
			"en-GB",
			"en-gb",
			"EN-GB",
			"de-AT",
			"sr-Latn",
			"zh-Hant",
			"es-419",
			"en-ZZ",
			"en-QM",
			"de-CH-1996",
			"sl-rozaj-biske",
			"de-DE-u-co-phonebk",
			"en-US-x-private",
			"x-private",
			"de-Latn-AT-1996-u-co-phonebk-x-abc",
		]))

	test("subtags that are not registered", (t) => {
		const invalid = (tag: string, expected: string[]) =>
			t.test(tag, (s) => {
				s.assert.equal(languages.checkTag(tag).valid, false)
				s.assert.deepEqual(summary(tag), expected)
			})
		invalid("xx", ["unregistered:language:xx"])
		invalid("eng", ["unregistered:language:eng"])
		invalid("fra", ["unregistered:language:fra"])
		invalid("qza", ["unregistered:language:qza"])
		invalid("en-UK", ["unregistered:region:UK"])
		invalid("en-Abcd", ["unregistered:script:Abcd"])
		invalid("en-abcde", ["unregistered:variant:abcde"])
		invalid("de-1996-1996", ["repeated:variant:1996"])
		invalid("en-a-bbb-a-ccc", ["repeated:singleton:a"])
	})

	test("prefixes", (t) => {
		const prefix = (tag: string, expected: string[]) =>
			t.test(tag, (s) => {
				// a variant without its prefix is still valid (RFC 5646 clause 2.2.9), and is reported
				s.assert.equal(languages.checkTag(tag).valid, true)
				s.assert.deepEqual(summary(tag), expected)
			})
		prefix("en-1996", ["prefix:variant:1996[de]"])
		prefix("sl-biske", ["prefix:variant:biske[sl-rozaj]"])
		prefix("de-CH-1996", [])
		prefix("sl-rozaj-biske", [])
	})

	test("deprecated, preferred and grandfathered", (t) => {
		const noted = (tag: string, expected: string[], registeredTag?: string) =>
			t.test(tag, (s) => {
				const check = languages.checkTag(tag)
				s.assert.equal(check.valid, true)
				s.assert.equal(check.registeredTag, registeredTag)
				s.assert.deepEqual(summary(tag), expected)
			})
		noted("in", ["deprecated:language:in->id"])
		noted("iw", ["deprecated:language:iw->he"])
		noted("sgn-GB", ["deprecated:redundant:sgn-GB->bfi"], "redundant")
		noted("zh-yue", ["deprecated:redundant:zh-yue->yue"], "redundant")
		noted("i-klingon", ["deprecated:grandfathered:i-klingon->tlh"], "grandfathered")
		noted("I-KLINGON", ["deprecated:grandfathered:I-KLINGON->tlh"], "grandfathered")
		noted("i-default", ["grandfathered:grandfathered:i-default"], "grandfathered")
		// a redundant tag that is not deprecated is valid, with nothing to report
		noted("sr-Latn", [], "redundant")
	})

	test("tags that are not well formed", (t) => {
		for (const tag of ["", "en-", "-en", "en--GB", "x", "en-x", "toolongtag9", "en-a", "1234", "en-GB-!"])
			t.test(JSON.stringify(tag), (s) => {
				const check = languages.checkTag(tag)
				s.assert.equal(check.wellFormed, false)
				s.assert.equal(check.valid, false)
			})
	})

	test("isKnown()", (t) => {
		const known = (tag: string, resp: number, pref?: string) => t.test(tag, (s) => s.assert.deepEqual(languages.isKnown(tag), pref ? { resp, pref } : { resp }))
		known("de-AT", languages.languageKnown)
		known("en-gb", languages.languageKnown)
		known("en-US-x-private", languages.languageKnown)
		known("xx", languages.languageUnknown)
		known("en-UK", languages.languageUnknown)
		known("sr-Latn", languages.languageRedundant)
		known("sgn-GB", languages.languageRedundant, "bfi")
		known("i-klingon", languages.languageRedundant, "tlh")
	})
})
