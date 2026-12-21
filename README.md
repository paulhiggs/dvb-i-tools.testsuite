# dvb-i-tools.testsuite
Test suite for [paulhiggs/dvb-i-tools](https://github.com/paulhiggs/dvb-i-tools)

The testsuite is for regression testing of the validator: a test fails when the findings of a document change.

## The test documents

Each `test-NNN/` directory holds the documents of one kind, and `TEST_GROUPS` in [documents.ts](documents.ts) gives the validator of each directory, with the request type of a content guide, the role of an XML AIT, or the market. [test-documents.ts](test-documents.ts) validates every `.xml` document of these directories, and compares the findings with those the document expects. [TESTS.md](TESTS.md) lists every document, with its description and the findings it expects, and the documents that expect each code.

### Writing a test document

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
