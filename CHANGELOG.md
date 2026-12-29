# Changelog

All notable changes to this project. Each entry links to its full per-version file in [changelog/](changelog/).

## [0.6.1](changelog/0.6.x/0.6.1.md) — 2026-12-28

Medicare lookups find enrollments and revocations listed under an additional NPI, provider searches filter by country, registry misses check CMS's weekly NPI files, and long practice lists are paged.

## [0.6.0](changelog/0.6.x/0.6.0.md) — 2026-12-28 · ⚠️ Breaking

Optional CMS Medicare participation and clinician group links in npi_get_provider, standalone group_npi rosters in npi_search_providers (making row status optional), and deactivation-report and search hint fixes.

## [0.5.3](changelog/0.5.x/0.5.3.md) — 2026-12-20

Provider search can return the matching practice address and all taxonomies in one call. Provider lookup reports CMS deactivation dates for NPIs missing from the registry.

## [0.5.2](changelog/0.5.x/0.5.2.md) — 2026-11-25

Resolved specialty searches keep only rows holding a resolved code, postal continuations name the exact value, content[] text is Markdown-escaped, npi_get_provider accepts npi and npi_numbers, and short-token, therapy, and dotted-credential resolver fixes.

## [0.5.1](changelog/0.5.x/0.5.1.md) — 2026-11-19

Authorized-official search, NUCC codes in taxonomy_description, matched-taxonomy and NUCC description fields, browse listings, and postal-code and specialty-resolution fixes.

## [0.5.0](changelog/0.5.x/0.5.0.md) — 2026-10-25

Provider query controls and specialty guidance

## [0.4.1](changelog/0.4.x/0.4.1.md) — 2026-10-08

Moves to mcp-ts-core 0.13.14: error results carry a request id, integer NPIs and postal codes, numeric strings for limit and skip, and null optional arguments are repaired before validation, the registry entries launch with npx, and the Docker image installs dependencies on the build platform.

## [0.4.0](changelog/0.4.x/0.4.0.md) — 2026-09-24

npi_search_providers continues past the 1200-match window by postal-code prefix and flags rows matched through an other name; taxonomy resolve handles credential abbreviations, dotted forms, and plural or stop-word-only queries.

## [0.3.0](changelog/0.3.x/0.3.0.md) — 2026-09-24

Taxonomy lookups return NUCC notes and active/inactive status, resolve stops returning inactive codes over the refreshed NUCC v26.1 set, and common specialty terms resolve to the right entry.

## [0.2.0](changelog/0.2.x/0.2.0.md) — 2026-09-24

Individual providers' records keep only practice-location addresses, NPIs are checked against their check digit before lookup, and malformed NPPES responses surface as ServiceUnavailable instead of a miss.

## [0.1.9](changelog/0.1.x/0.1.9.md) — 2026-09-20

Adopt @cyanheads/mcp-ts-core ^0.13.6 — tool arguments pass a pre-validation step that drops client-added keys and rewrites case-style spellings, and an out-of-schema argument is rejected as InvalidParams carrying a schema-derived recovery hint.

## [0.1.8](changelog/0.1.x/0.1.8.md) — 2026-08-24

Adopt MCP SDK v2 compatibility, stricter tool contracts, cache hints, explicit stateless serving, and expanded correctness test lanes

## [0.1.7](changelog/0.1.x/0.1.7.md) — 2026-07-11

Ship the NOTICE file in the npm tarball so the AMA/NUCC taxonomy attribution reaches npm consumers (#2)

## [0.1.6](changelog/0.1.x/0.1.6.md) — 2026-07-11

npi_lookup_taxonomy: resolve lay-term/abbreviation specialties, page truncated results via skip, and attribute the bundled NUCC taxonomy to AMA/NUCC (#1, #7, #2)

## [0.1.5](changelog/0.1.x/0.1.5.md) — 2026-07-11

npi_get_provider: drop the NPPES placeholder sentinel on name fields, stop conflating upstream failures with missing NPIs, and decode more record/endpoint fields (#6, #8, #9)

## [0.1.4](changelog/0.1.x/0.1.4.md) — 2026-07-11

npi_search_providers location post-filter and blank-state fixes (#4, #5); mcp-ts-core ^0.10.14; Socket supply-chain scanning and a 3-day release-age guard

## [0.1.3](changelog/0.1.x/0.1.3.md) — 2026-06-20

mcp-ts-core ^0.10.9 maintenance — devcheck gains Dependency Specifiers and plugin-manifest packaging checks; bundled framework scripts and skills re-synced

## [0.1.2](changelog/0.1.x/0.1.2.md) — 2026-06-15

Public hosted endpoint at npi-providers.caseyjhand.com/mcp

## [0.1.1](changelog/0.1.x/0.1.1.md) — 2026-06-14

Scope the README header to the published npm name and add the repository field to manifest.json.

## [0.1.0](changelog/0.1.x/0.1.0.md) — 2026-06-13

Initial release: NPPES provider search/decode and offline NUCC taxonomy resolution over @cyanheads/mcp-ts-core.
