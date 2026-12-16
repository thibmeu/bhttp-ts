# Changes

## Version 1.0.0

Released 2026-12-16

### Fixed

- Both buffered and streaming Fetch request encoders now reject an invalid
  Host header or a Host that disagrees with the URL authority before reading
  the body. They use the same host and port comparison as the decoders.

## Version 0.7.2

Released 2026-11-28

### Fixed

- Decoders accept a message that ends after its control data, omitting an empty
  header section along with the content and trailers. RFC 9458 Appendix A does
  this, and martinthomson/ohttp accepts it.
- Field values with leading or trailing SP or HTAB are rejected as RFC 9292
  Section 3.6 requires. They used to be trimmed, Cookie included. Encoders
  strip them instead, since Fetch leaves a trailing SP when it joins a repeated
  field with an empty value.

## Version 0.7.1

Released 2026-11-26

### Fixed

- `BHttpEncoder` now enforces `maxMetadataSize` (default 64 KiB), like
  `BHttpDecoder`. It used to encode messages that a default decoder rejects.

## Version 0.7.0

Released 2026-11-23

### Changed

- `BHttpDecoder` now limits metadata to 64 KiB by default. Set `maxMetadataSize` to
  change it.
- Fetch decoding rejects content on GET and HEAD requests and on 204, 205, and 304
  responses. It used to drop it.
- Fetch decoding requires the Host header and request authority to match, and
  rejects field names that aren't tokens and values containing NUL, CR, or LF.
- Fetch encoding rejects URLs without a host or a slash-prefixed path.
- `BHttpStreamDecoder` reports the request authority as encoded and no longer
  fills it in from the Host header.

### Fixed

- A response stream encoder that throws on an invalid status can be reused.

## Version 0.6.1

Released 2026-09-30

### Added

- Function padding policies for buffered and streaming encoders, plus `padme` and
  `padmeWithFloor` helpers. Numeric padding keeps its existing behavior.

### Fixed

- Cancel buffered bodies when padding policies throw, and allocate from the checked
  padded total without calling the policy again.

## Version 0.6.0

Released 2026-09-15

- Reject header characters above `0xFF` when the Fetch runtime accepts them,
  instead of silently truncating them during encoding.

- Wait for the complete message when decoding bodyless Fetch streams, so invalid
  trailers and padding are always detected.
- Reject responses with invalid status codes, including `Response.error()`, in
  buffered encoding, as streaming encoding already does.
- Preserve header and trailer values as opaque HTTP bytes. Values containing
  bytes `0x80`–`0xFF` are no longer converted to UTF-8 or rejected during decoding.
- Encode header ByteStrings with indexed byte copies, avoiding callback overhead.
- Retain completed indeterminate fields across streaming pushes, avoiding repeated
  parsing of fragmented headers, informational responses, and trailers.
- Reject final response statuses outside `200`–`599` with `InvalidMessageError`
  before parsing headers in the buffered decoder.
- Reject truncated fields and section overruns, preserve repeated headers, and
  decode bodyless responses correctly. Discard streaming padding as it arrives.
- Add `padding` to buffered and streaming Fetch encoders to pad complete messages
  to a byte multiple. Padding defaults to `0` (disabled).
- Streaming Fetch encoders now accept `maxMessageSize`; the limit includes padding.
- Publish ESM only.

## Version 0.5.4

Released 2026-08-26

- Bound known-length encoding without an intermediate body copy.

## Version 0.5.3

Released 2026-08-22

- Add bounded, backpressure-aware Fetch streams with reliable cleanup.

## Version 0.5.2

Released 2026-08-22

- Add `maxMetadataSize` to `BHttpStreamDecoder`, with a default limit of 64 KiB.
  Reject metadata declarations that exceed the limit before buffering their
  contents, using `MetadataLimitExceededError`. Content and padding are excluded.

## Version 0.5.1

Released 2026-08-19

- Update quicvarint to 0.2.1. Packaging only: it ships `src/` once instead of
  inlining the sources into every sourcemap. The emitted JS is unchanged.
- Run the suite in workerd (`npm run test:workers`). The cloudflare job only ran
  the sample's smoke test, so none of the 74 tests had ever run there. They pass.
- Drop `engines: node >=22`. CI tests the runtimes directly.

## Version 0.5.0

Released 2026-08-18

- Route all variable-length integer encoding and decoding through quicvarint
  0.2.0, removing the three local implementations (the decoder's, the encoder's,
  and the encoder's length calculation). All three assembled 8-byte values by
  shifting, and JS bitwise operators truncate to int32, so values at or above
  2^32 were silently corrupted rather than rejected: `encodeVli(5e9)` emitted
  bytes that decode to roughly 1.67e15, and `2^32` decoded as `1`.
- Reject VLI values above 2^31-1 instead of corrupting them. The encoder
  previously claimed to accept lengths up to `Number.MAX_SAFE_INTEGER`, so the
  largest encodable field drops from a nominal 2^53 to 2 GiB — but every value
  past 2^32 was already being written wrong.
- `decodeVli()` now throws on a value above the maximum instead of returning
  `undefined`. An incremental caller reads `undefined` as "need more bytes", so
  a malformed length stalled the stream rather than rejecting the message.
- Read VLIs in the streaming decoder through a reusable cursor rather than
  allocating a subarray and a result object per read. Stream decode is 2-35%
  faster depending on message shape.
- Fix the streaming decoder losing track of a known-length headers section when
  a push ends inside it. The rollback restored the read offset but left the
  section length marked as already read, so the next push parsed that length as
  a header-name length and ran names and values together — a raw `TypeError`
  from `Headers.set`, not a `BHttpError`. Every known-length message split
  anywhere in its headers was affected, including any fed byte by byte.
- Report a VLI larger than this package supports as `NotSupportedError` rather
  than `InvalidMessageError`. RFC 9292 allows values to 2^62-1, so an
  over-large VLI is a well-formed message this package cannot represent, not a
  malformed one. Errors carry the underlying failure as `cause`.

## Version 0.4.5

Released 2026-06-10

- Improve streaming decoder performance: `push()` adopts the incoming buffer by
  reference when the previous one is fully consumed, instead of copying every
  pushed buffer, and content events are `subarray` views into it. Callers must
  not mutate a buffer after pushing it.
- Emit content bytes as they arrive instead of buffering until an encoded
  content chunk is contiguous, which re-copied the growing remainder on every
  push (O(n²) for chunks larger than the pushes). One encoded chunk may now
  surface as several content events, so chunk boundaries are not preserved; a
  message that ends mid-chunk fails as incomplete rather than as invalid
  padding.
- Add `encodeContentChunkParts()` to the streaming encoders: returns the VLI
  length prefix and the data as two parts, skipping the full-body copy of
  `encodeContentChunk()`.

## Version 0.4.4

Released 2026-06-08

- Accept truncated messages as required by RFC 9292 Section 3.8. The decoder and
  streaming decoder now read an omitted empty trailer section (and omitted empty
  content when the trailers are dropped too) as zero-length, instead of throwing
  "Unexpected end of buffer" or "Incomplete message". Truncation anywhere else,
  such as mid control data or headers, is still rejected as invalid.

## Version 0.4.3

Released 2026-06-06

- Fix the encoder to compute VLI length prefixes, buffer sizes, and offsets
  from UTF-8 byte lengths instead of `String.length`. Header values containing
  Latin-1 characters (U+0080–U+00FF) previously produced an undersized buffer
  and a corrupt encoding.
  The Unreleased header-byte fix replaces this UTF-8 encoding with opaque bytes.
- Improve streaming decoder performance: `push()` now drops already-consumed
  bytes before appending, avoiding O(n²) re-buffering when a message is fed in
  many small chunks.
- Improve decoder performance: read content and field values as `subarray`
  views instead of copying with `slice`.
- Add a `npm run bench` benchmark suite (Vitest) and a CI job that compares
  benchmarks against `main`.

## Version 0.4.2

Released 2026-06-06

- sideEffects: false
- Update dependencies: quicvarint 0.1.7, and dev tooling to Biome 2,
  TypeScript 6, Vitest 4 (with the `@vitest/browser-playwright` provider)
- Update sample dependencies: Cloudflare Workers sample to
  `@cloudflare/vitest-pool-workers` 0.16 + Vitest 4 (new `cloudflareTest`
  plugin config), Fastly sample to `@fastly/js-compute` 3.42
- Test CI against a Node.js 24 + 26 matrix
- Add multi-runtime CI (Bun, Cloudflare Workers, Fastly Compute, browser via Vitest)
- Add a Fastly Compute sample under `samples/fastly`
- Publish to npm via trusted publishing (OIDC); drop the stored npm token
- Bump CodeQL and GitHub Actions to current major versions
- Track GitHub Actions with Dependabot

## Version 0.4.1

Released 2026-06-06

- Migrate bundler from tsup to tsdown

## Version 0.4.0

Released 2026-03-13

- Fork from dajiaji/bhttp-js
- Convert from Deno to npm package
- Add streaming encoder/decoder API
- Add VLI utilities export
- Require Node.js >= 22
- Use vitest for testing
- Use tsup for bundling
- Use biome for linting/formatting

## Version 0.3.6

Released 2024-12-05

- [(#194) Fix URL encoding not to drop query parameters.](https://github.com/dajiaji/bhttp-js/pull/194)
- [(#193) Remove redundant samples from README.](https://github.com/dajiaji/bhttp-js/pull/193)
- [(#192) Update README.](https://github.com/dajiaji/bhttp-js/pull/192)
- Update dev dependencies.
  - [(#190) Bump @playwright/test to 1.49.0.](https://github.com/dajiaji/bhttp-js/pull/190)
  - [(#189) Bump @fastly/js-compute to 3.27.7.](https://github.com/dajiaji/bhttp-js/pull/189)
  - [(#183) Bump cookie to 0.7.2 in samples.](https://github.com/dajiaji/bhttp-js/pull/183)
  - [(#183) Bump youch to 3.3.4 in samples.](https://github.com/dajiaji/bhttp-js/pull/183)
  - [(#181) Bump vite to 5.4.7 in samples.](https://github.com/dajiaji/bhttp-js/pull/181)
  - [(#180) Bump rollup to 4.22.4 in samples.](https://github.com/dajiaji/bhttp-js/pull/180)

## Version 0.3.5

Released 2024-08-13

- [(#165) Refine README to follow JSR support.](https://github.com/dajiaji/bhttp-js/pull/165)
- [(#164) Fix dnt error with node_modules.](https://github.com/dajiaji/bhttp-js/pull/164)
- [(#162) Make Bun test use JSR.](https://github.com/dajiaji/bhttp-js/pull/162)
- [(#161) Add Node.js 22 to CI.](https://github.com/dajiaji/bhttp-js/pull/161)
- [(#159) Add sample for Cloudflare Workers.](https://github.com/dajiaji/bhttp-js/pull/159)
- [(#158) Add sample for Bun.](https://github.com/dajiaji/bhttp-js/pull/158)
- [(#156) Make cloudflare test use JSR.](https://github.com/dajiaji/bhttp-js/pull/156)

## Version 0.3.4

Released 2024-08-11

- [(#153) Quit to use deno bundle.](https://github.com/dajiaji/bhttp-js/pull/153)
- [(#153) Remove files from deno.json.](https://github.com/dajiaji/bhttp-js/pull/153)
- [(#152) Add samples/deno.](https://github.com/dajiaji/bhttp-js/pull/152)
- [(#151) Use publish.exclude on deno.json.](https://github.com/dajiaji/bhttp-js/pull/151)
- [(#150) Use \<a\> for badges on README.](https://github.com/dajiaji/bhttp-js/pull/150)

## Version 0.3.3

Released 2024-08-09

- [(#148) Deploy to JSR.](https://github.com/dajiaji/bhttp-js/pull/148)
- [(#145) Introduce jsr:@std for testing.](https://github.com/dajiaji/bhttp-js/pull/145)
- Update dev dependencies.
  - [(#147) Bump @fastly/js-compute to 3.20.0.](https://github.com/dajiaji/bhttp-js/pull/147)
  - [(#146) Bump @playwright/test to 1.46.0.](https://github.com/dajiaji/bhttp-js/pull/146)

## Version 0.3.2

Released 2024-08-05

- Update dev dependencies.
  - [(#143) Bump @deno/dnt to 0.41.2.](https://github.com/dajiaji/bhttp-js/pull/143)

## Version 0.3.1

Released 2024-08-04

- [(#141) Remove --local option from wrangler dev.](https://github.com/dajiaji/bhttp-js/pull/141)
- [(#141) Add --config to deno test on test/runtimes/*.](https://github.com/dajiaji/bhttp-js/pull/141)
- Update dev dependencies.
  - [(#141) Bump @playwright/test to 1.45.3.](https://github.com/dajiaji/bhttp-js/pull/141)
  - [(#141) Bump @fastly/js-compute to 3.19.0.](https://github.com/dajiaji/bhttp-js/pull/141)
  - [(#141) Bump deno.land/std to 0.224.0](https://github.com/dajiaji/bhttp-js/pull/141)
  - [(#141) Bump deno.land/x/dnt to 0.40.0](https://github.com/dajiaji/bhttp-js/pull/141)
  - [(#141) Bump actions-gh-pages to v4](https://github.com/dajiaji/bhttp-js/pull/141)
  - [(#141) Bump wrangler to 3.68.0](https://github.com/dajiaji/bhttp-js/pull/141)

## Version 0.3.0

Released 2023-11-26

- [(#112) Add support for Node.js v21.](https://github.com/dajiaji/bhttp-js/pull/112)
- [(#111) Use multiple versions (0.6.x, 0.7.x, 0.8.x, 1.x) on bun CI.](https://github.com/dajiaji/bhttp-js/pull/111)
- [(#109) Fix error on dnt.ts.](https://github.com/dajiaji/bhttp-js/pull/109)
- [(#109) Make dnt emit type declaration inline.](https://github.com/dajiaji/bhttp-js/pull/109)
- Update dev dependencies.
  - [(#110) Bump deno.land/std to 0.208.0.](https://github.com/dajiaji/bhttp-js/pull/110)
  - [(#110) Bump deno.land/x/dnt to 0.39.0.](https://github.com/dajiaji/bhttp-js/pull/110)
  - [(#109) Bump actions/checkout to v4.](https://github.com/dajiaji/bhttp-js/pull/109)
  - [(#109) Bump actions/setup-node to v4.](https://github.com/dajiaji/bhttp-js/pull/109)
  - [(#108) Bump playwright/test to 1.40.0.](https://github.com/dajiaji/bhttp-js/pull/108)
  - [(#107) Bump @fastly/js-compute to 3.7.3.](https://github.com/dajiaji/bhttp-js/pull/107)

## Version 0.2.3

Released 2023-09-23

- [(#99) Add support for Node.js v20.](https://github.com/dajiaji/bhttp-js/pull/99)
- [(#99) Merge import-map.json to deno.json.](https://github.com/dajiaji/bhttp-js/pull/99)
- [(#99) Update dnt typeCheck to 'both'.](https://github.com/dajiaji/bhttp-js/pull/99)
- [(#39) Add SECURITY.md.](https://github.com/dajiaji/bhttp-js/pull/39)
- [(#31) Refactor test.](https://github.com/dajiaji/bhttp-js/pull/31)
- Update dev dependencies.
  - [(#99) Bump deno.land/std to 0.201.0.](https://github.com/dajiaji/bhttp-js/pull/99)
  - [(#99) Bump deno.land/dnt to 0.38.1.](https://github.com/dajiaji/bhttp-js/pull/99)
  - [(#98) Bump playwright/test to 1.38.1.](https://github.com/dajiaji/bhttp-js/pull/98)
  - [(#87) Bump @fastly/js-compute to 3.2.1.](https://github.com/dajiaji/bhttp-js/pull/87)
  - [(#40) Bump http-cache-semantics to 4.1.1.](https://github.com/dajiaji/bhttp-js/pull/40)

## Version 0.2.2

Released 2023-01-15

- [(#25) Add support for @fastry/js-compute.](https://github.com/dajiaji/bhttp-js/pull/25)
- [(#24) Add support for bun.](https://github.com/dajiaji/bhttp-js/pull/24)
- [(#18) Add dependabot.yml.](https://github.com/dajiaji/bhttp-js/pull/18)
- Update dev dependencies.
  - [(#27) Bump std to 0.172.0.](https://github.com/dajiaji/bhttp-js/pull/27)
  - [(#27) Bump dnt to 0.33.0.](https://github.com/dajiaji/bhttp-js/pull/27)
  - [(#23) Bump wrangler to 2.7.1.](https://github.com/dajiaji/bhttp-js/pull/23)
  - [(#19) Bump playwright/test to 1.29.2.](https://github.com/dajiaji/bhttp-js/pull/19)

## Version 0.2.1

Released 2022-11-13

- [(#16) Fix bug on VLI value processing.](https://github.com/dajiaji/bhttp-js/pull/16)
- [(#15) Add test for sample data including trailer.](https://github.com/dajiaji/bhttp-js/pull/15)

## Version 0.2.0

Released 2022-11-13

- [(#13) Allow ArrayBuffer for BHttpDecoder.](https://github.com/dajiaji/bhttp-js/pull/13)
- [(#12) Add test for Cloudflare Workers.](https://github.com/dajiaji/bhttp-js/pull/12)
- [(#11) Add test for web browser.](https://github.com/dajiaji/bhttp-js/pull/11)

## Version 0.1.1

Released 2022-11-11

- [(#6) Add sample for Node.js.](https://github.com/dajiaji/bhttp-js/pull/6)
- [(#6) Add supported environments to README.](https://github.com/dajiaji/bhttp-js/pull/6)

## Version 0.1.0

Released 2022-11-11

- First public preview release.
