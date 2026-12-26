# dvb-i-tools.testsuite
Test suite for [paulhiggs/dvb-i-tools](https://github.com/paulhiggs/dvb-i-tools)

The testsuite is for regression testing of the validator: a test fails when the findings of a document change.

The tests import the packages of dvb-i-tools by name, `dvb-i-validator/internal/error_list.ts` for example, and the modules of its server from `../lib/` ([dvb-i-tools #313](https://github.com/paulhiggs/dvb-i-tools/issues/313)). The packages run from their TypeScript sources with `node --conditions=source`, which the test scripts of dvb-i-tools give: run a test file on its own with `node --conditions=source test-documents.ts`.

## The test documents

Each `test-NNN/` directory holds the documents of one kind, and `TEST_GROUPS` in [documents.ts](documents.ts) gives the validator of each directory, with the request type of a content guide, the role of an XML AIT, or the market. [test-documents.ts](test-documents.ts) validates every `.xml` document of these directories, and compares the findings with those the document expects. [TESTS.md](TESTS.md) lists every document, with its description and the findings it expects, and the documents that expect each code.

### Writing a test document

Every new or changed rule or code of the validator comes with at least one invalid document, which expects the code, and one legitimate document, which shows the value accepted. A rule with a limit has a document on each side of it, and a rule that depends on the A177 revision has one at the last revision of the old behaviour and one at the first of the new ([dvb-i-tools #109](https://github.com/paulhiggs/dvb-i-tools/issues/109)).

A document says what it tests, and what it should give:

```xml
<?xml version="1.0" encoding="UTF-8"?>
<!-- dvb-i-tools.description: all the applications of a Template XML AIT have the same orgId and appId (A177r8 clause 5.2.3.6) -->
<ServiceDiscovery xmlns="urn:dvb:mhp:2009" ...>
	...
	<!-- dvb-i-tools.expect errors:[{"code":"AIT015"}] -->
	<Application>
```

- **The description** is one `<!-- dvb-i-tools.description: … -->` comment before the root element, of one or two sentences. It says what the document has or lacks, and the rule of the validator it tests, with the clause its finding cites when there is one. A document that is valid on purpose says what it shows is permitted, such as a boundary value, an optional element or an earlier revision of A177. The tests show it, a failing test gives it, and a document without one fails.
- **The expected findings** are in `<!-- dvb-i-tools.expect … -->` comments, next to the element that causes each finding: `fatals`, `errors`, `warnings`, `informationals`, `suppressed` and `debugs`, each a list of `{"code": …, "count": …}` (the count is 1 if not given). A document that gives no findings says `<!-- dvb-i-tools.expect "no errors" -->`, which is never given with an expected finding. The test of a document that does so fails, as does one with a `dvb-i-tools.expect` comment that is neither. Every finding must be expected, as many times as it occurs.
- A document that cannot hold a comment has a `<name>.expect.json` file beside it instead, with these lists and its `description`.

After adding or changing documents, regenerate the index with `npm run tests-index` in dvb-i-tools, and commit `TESTS.md` with them: a test fails when it is not up to date. `npm run tests-index -- --missing` also lists the documents that have no description ([dvb-i-tools #277](https://github.com/paulhiggs/dvb-i-tools/issues/277)).

## The other tests

[test-runner.ts](test-runner.ts) runs every test file (`npm test` in dvb-i-tools). Besides the documents, these test what a document cannot:

- [test-app.ts](test-app.ts): the web server, its endpoints, options and pages, with local servers for the documents and images it retrieves
- [test-expressions.ts](test-expressions.ts), [test-lookups.ts](test-lookups.ts) and [test-languages.ts](test-languages.ts): the patterns, classification schemes and language tags the rules use
- [test-revisions.ts](test-revisions.ts): the comparison of the A177 and TV-Anytime revisions
- [test-traversal.ts](test-traversal.ts): the documents a validation traverses into (a service list from a registry response, and a playlist, an XML AIT and the content guide requests from a service list), served by a local server: the limits of depth and number (`TRAV002`, `TRAV003`), a document referenced more than once, an HTTP error and a server that does not answer
- [test-images.ts](test-images.ts): the properties of an image that A177 restricts (`IMG003`, `IMG005`-`IMG009`), with images made by sharp and served by a local server
- [test-signatures.ts](test-signatures.ts): the checks of a resource against its signature policy, with the test keys and certificates of [res/jws](res/jws) and [res/tls](res/tls): each form of X-JWS-Signature (`JWS001`-`JWS010`), the certificate chains of local HTTPS servers (`TLS001`, `TLS003`), the severity that the policy's Enforcement gives, and the hosts a SubjectConstraint permits
- [test-query.ts](test-query.ts): the query parameters of the validator's own Service List Registry, requested from `/query` over HTTP: the offerings that each parameter, and the A177 revision in the User-Agent, selects, inline images, and the queries answered with 400. Each answer is also validated against its query
- [test-limits.ts](test-limits.ts): valid service lists just under and just over the 10 MB limits of a document sent to be validated (413) and of one retrieved, and the time taken to refuse a long tag that is not well formed
- [fuzz/test-fuzz.ts](../fuzz/test-fuzz.ts), in the validator's repository, not here, so that it runs without the testsuite and the OpenSSF Scorecard finds it (#276), and run by test-runner.ts with the others: property-based tests (fuzzing) with fast-check of the code that reads what a client or a document gives: the header of an image, the encoding of a document, the query of a registry, the URL of a retrieval and the image variant added to it, and a value written to the log or put in a page. Each property is checked with 100 generated values, or `FUZZ_RUNS` of them (for example `FUZZ_RUNS=100000 npm run test-fuzz`)

[test-ui.ts](test-ui.ts) tests the web pages in a browser with Playwright (`npm run test-ui` in dvb-i-tools, #276). It is not run by `npm test`, as it needs the browsers: install them once with `npx playwright install chromium firefox webkit`. It tests behaviour, not pixels:
- the layout: no page is wider than a phone (375 px) or a desktop (1024 px) window
- the theme: System follows the browser's colour scheme, a chosen theme overrides it, is kept and is applied to the other open pages, and the choice is only shown with JavaScript
- the compact form: More options is folded on a narrow screen
- the form's choices: the field of File or URL, the options of each document type, and the User-Agent revisions of each market
- the live view of a traversal, served by a local server, and the filter of its results
- no console errors, exceptions or content security policy violations
- the accessibility of each page (WCAG 2.2 AA, with axe) in the light and the dark theme

It runs Chromium, Firefox and WebKit, or those of `UI_BROWSERS` (for example `UI_BROWSERS=chromium`, as CI does). A browser that is not installed is skipped.
