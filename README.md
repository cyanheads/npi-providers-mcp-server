<div align="center">
  <h1>@cyanheads/npi-providers-mcp-server</h1>
  <p><b>Search NPPES providers and resolve NUCC specialty codes via MCP over STDIO or Streamable HTTP.</b>
  <div>3 Tools • 2 Data Resources • 1 Skill</div>
  </p>
</div>

<div align="center">

[![Version](https://img.shields.io/badge/Version-0.6.1-blue.svg?style=flat-square)](./CHANGELOG.md) [![License](https://img.shields.io/badge/License-Apache%202.0-orange.svg?style=flat-square)](./LICENSE) [![Docker](https://img.shields.io/badge/Docker-ghcr.io-2496ED?style=flat-square&logo=docker&logoColor=white)](https://github.com/users/cyanheads/packages/container/package/npi-providers-mcp-server) [![MCP SDK](https://img.shields.io/badge/MCP%20SDK-^2.6.0-green.svg?style=flat-square)](https://modelcontextprotocol.io/) [![npm](https://img.shields.io/npm/v/%40cyanheads%2Fnpi-providers-mcp-server?style=flat-square&logo=npm&logoColor=white)](https://www.npmjs.com/package/@cyanheads/npi-providers-mcp-server) [![TypeScript](https://img.shields.io/badge/TypeScript-^7.1.2-3178C6.svg?style=flat-square)](https://www.typescriptlang.org/) [![Bun](https://img.shields.io/badge/Bun-v1.5.0-blueviolet.svg?style=flat-square)](https://bun.sh/)

</div>

<div align="center">

[![Install in Claude Desktop](https://img.shields.io/badge/Install_in-Claude_Desktop-D97757?style=for-the-badge&logo=anthropic&logoColor=white)](https://github.com/cyanheads/npi-providers-mcp-server/releases/latest/download/npi-providers-mcp-server.mcpb) [![Install in Codex](https://img.shields.io/badge/Install_in-Codex-000000?style=for-the-badge&logo=data%3Aimage%2Fsvg%2Bxml%3Bbase64%2CPHN2ZyByb2xlPSJpbWciIHZpZXdCb3g9IjAgMCAyNCAyNCIgeG1sbnM9Imh0dHA6Ly93d3cudzMub3JnLzIwMDAvc3ZnIj48dGl0bGU%2BT3BlbkFJPC90aXRsZT48cGF0aCBmaWxsPSJ3aGl0ZSIgZD0iTTIyLjI4MTkgOS44MjExYTUuOTg0NyA1Ljk4NDcgMCAwIDAtLjUxNTctNC45MTA4IDYuMDQ2MiA2LjA0NjIgMCAwIDAtNi41MDk4LTIuOUE2LjA2NTEgNi4wNjUxIDAgMCAwIDQuOTgwNyA0LjE4MThhNS45ODQ3IDUuOTg0NyAwIDAgMC0zLjk5NzcgMi45IDYuMDQ2MiA2LjA0NjIgMCAwIDAgLjc0MjcgNy4wOTY2IDUuOTggNS45OCAwIDAgMCAuNTExIDQuOTEwNyA2LjA1MSA2LjA1MSAwIDAgMCA2LjUxNDYgMi45MDAxQTUuOTg0NyA1Ljk4NDcgMCAwIDAgMTMuMjU5OSAyNGE2LjA1NTcgNi4wNTU3IDAgMCAwIDUuNzcxOC00LjIwNTggNS45ODk0IDUuOTg5NCAwIDAgMCAzLjk5NzctMi45MDAxIDYuMDU1NyA2LjA1NTcgMCAwIDAtLjc0NzUtNy4wNzI5em0tOS4wMjIgMTIuNjA4MWE0LjQ3NTUgNC40NzU1IDAgMCAxLTIuODc2NC0xLjA0MDhsLjE0MTktLjA4MDQgNC43NzgzLTIuNzU4MmEuNzk0OC43OTQ4IDAgMCAwIC4zOTI3LS42ODEzdi02LjczNjlsMi4wMiAxLjE2ODZhLjA3MS4wNzEgMCAwIDEgLjAzOC4wNTJ2NS41ODI2YTQuNTA0IDQuNTA0IDAgMCAxLTQuNDk0NSA0LjQ5NDR6bS05LjY2MDctNC4xMjU0YTQuNDcwOCA0LjQ3MDggMCAwIDEtLjUzNDYtMy4wMTM3bC4xNDIuMDg1MiA0Ljc4MyAyLjc1ODJhLjc3MTIuNzcxMiAwIDAgMCAuNzgwNiAwbDUuODQyOC0zLjM2ODV2Mi4zMzI0YS4wODA0LjA4MDQgMCAwIDEtLjAzMzIuMDYxNUw5Ljc0IDE5Ljk1MDJhNC40OTkyIDQuNDk5MiAwIDAgMS02LjE0MDgtMS42NDY0ek0yLjM0MDggNy44OTU2YTQuNDg1IDQuNDg1IDAgMCAxIDIuMzY1NS0xLjk3MjhWMTEuNmEuNzY2NC43NjY0IDAgMCAwIC4zODc5LjY3NjVsNS44MTQ0IDMuMzU0My0yLjAyMDEgMS4xNjg1YS4wNzU3LjA3NTcgMCAwIDEtLjA3MSAwbC00LjgzMDMtMi43ODY1QTQuNTA0IDQuNTA0IDAgMCAxIDIuMzQwOCA3Ljg3MnptMTYuNTk2MyAzLjg1NThMMTMuMTAzOCA4LjM2NCAxNS4xMTkyIDcuMmEuMDc1Ny4wNzU3IDAgMCAxIC4wNzEgMGw0LjgzMDMgMi43OTEzYTQuNDk0NCA0LjQ5NDQgMCAwIDEtLjY3NjUgOC4xMDQydi01LjY3NzJhLjc5Ljc5IDAgMCAwLS40MDctLjY2N3ptMi4wMTA3LTMuMDIzMWwtLjE0Mi0uMDg1Mi00Ljc3MzUtMi43ODE4YS43NzU5Ljc3NTkgMCAwIDAtLjc4NTQgMEw5LjQwOSA5LjIyOTdWNi44OTc0YS4wNjYyLjA2NjIgMCAwIDEgLjAyODQtLjA2MTVsNC44MzAzLTIuNzg2NmE0LjQ5OTIgNC40OTkyIDAgMCAxIDYuNjgwMiA0LjY2ek04LjMwNjUgMTIuODYzbC0yLjAyLTEuMTYzOGEuMDgwNC4wODA0IDAgMCAxLS4wMzgtLjA1NjdWNi4wNzQyYTQuNDk5MiA0LjQ5OTIgMCAwIDEgNy4zNzU3LTMuNDUzN2wtLjE0Mi4wODA1TDguNzA0IDUuNDU5YS43OTQ4Ljc5NDggMCAwIDAtLjM5MjcuNjgxM3ptMS4wOTc2LTIuMzY1NGwyLjYwMi0xLjQ5OTggMi42MDY5IDEuNDk5OHYyLjk5OTRsLTIuNTk3NCAxLjQ5OTctMi42MDY3LTEuNDk5N1oiLz48L3N2Zz4%3D)](https://developers.openai.com/codex/mcp) [![Install in GitHub Copilot](https://img.shields.io/badge/Install_in-GitHub_Copilot-000000?style=for-the-badge&logo=githubcopilot&logoColor=white)](https://vscode.dev/redirect?url=vscode:mcp/install?%7B%22name%22%3A%22npi-providers-mcp-server%22%2C%22command%22%3A%22npx%22%2C%22args%22%3A%5B%22-y%22%2C%22%40cyanheads%2Fnpi-providers-mcp-server%22%5D%7D)

[![Framework](https://img.shields.io/badge/Built%20on-@cyanheads/mcp--ts--core-67E8F9?style=flat-square)](https://www.npmjs.com/package/@cyanheads/mcp-ts-core)

</div>

<div align="center">

**Public Hosted Server:** [https://npi-providers.caseyjhand.com/mcp](https://npi-providers.caseyjhand.com/mcp)

</div>

---

## Overview

The US healthcare provider directory over the live, keyless NPPES NPI Registry, bundled NUCC specialty taxonomy, and keyless CMS Data API public files. Search doctors and organizations by name, location, specialty, or Medicare group NPI, decode any NPI to its provider record with optional Medicare fee-for-service participation and group-practice affiliations, and browse the NUCC specialty taxonomy.

### Tools

| Tool | Description |
|:---|:---|
| `npi_search_providers` | Search the NPPES registry by name, organization, an organization's authorized official, location, provider type, and specialty (resolved through the bundled NUCC taxonomy), or pass `group_npi` alone to list a Medicare group practice's affiliated clinicians from CMS public files. |
| `npi_get_provider` | Fetch the NPPES professional-practice record for up to 10 NPIs — taxonomies, practice addresses, credentials, identifiers, endpoints, and status — with optional CMS Medicare FFS participation (`include: ["medicare"]`) and clinician group reassignments (`include: ["groups"]`). Withholds individual mailing addresses and Opt Out street/city/ZIP, pages additional practice locations, and checks registry misses against the monthly CMS deactivation report and the weekly files published since. |
| `npi_lookup_taxonomy` | Resolve, fetch, or browse the NUCC Healthcare Provider Taxonomy — fully offline. |

### Resources

| Resource | Description |
|:---|:---|
| `npi://provider/{npi}` | A single provider's decoded registry record by NPI. |
| `npi://taxonomy/{code}` | A single NUCC taxonomy entry by code — the resource twin of `npi_lookup_taxonomy` mode `get`. |

All resource data is also reachable via tools; the resources are convenience twins for resource-capable clients.

The bundled `npi-providers-guide` skill is available at `skill://npi-providers-guide/SKILL.md`. It covers specialty cohorts, provider identity, exhaustive directory searches, and CMS Medicare participation and group-practice lookups.

## Capability reference

### `npi_search_providers` <sub>tool</sub>

- Search NPPES by `name_search` (single token maps to `last_name` only; two or more tokens map first and last), `first_name` / `last_name` (individuals, or organizations' authorized officials with `name_role: "authorized_official"`, which requires a first or last name), `organization_name` (organizations), `provider_type`, `city` / `state` / `country_code` / `postal_code` (practice addresses only, two-letter state and country codes in either case), and a plain-language `specialty` resolved through the bundled NUCC taxonomy, or `taxonomy_description` (a NUCC code, an exact display name, or the registry's description text, never together with `specialty`). In names, cities and taxonomy text, Latin accents are removed, typographic apostrophes, dashes and spaces are made plain, and a tab or line break is sent as a space, with the searched spelling in `notice`. Punctuation and spacing are otherwise matched as sent: `OBrien` and `O'Brien` find different providers.
- `country_code` takes a code from the registry's own country list (`UK` is searched as `GB`). A country other than `US` can stand alone or with `state`; `US` also needs a name, `city`, `postal_code` or specialty. One practice location, primary or secondary, must satisfy every location field. Puerto Rico, Guam and the other US territories are states of `US`, so send `state`. Some US and territory practices are recorded under `UM` instead, and a `US` search leaves them out. US military practices abroad are mostly recorded under `US` (state `AE`, `AP` or `AA`), and the rest under the host country. Abroad, a province is often recorded spelled out, which a `state` code never matches.
- `taxonomy_description` passes through a display name that starts a NUCC classification or specialization (`Critical Access Hospital`). Unknown and inactive codes fail locally. Resolved searches keep only providers holding a resolved code, with classification codes covering the whole classification. A newer code counts under a classification if it shares a resolved code’s first four characters and its description is the classification text alone or followed by `, `. Free text is unfiltered.
- Pair a state with another criterion (a `country_code` other than `US` counts). Keep individual and organization criteria separate. `*` goes only at the end of a value, after at least two characters. In a name or city it finds nothing after a period or `(`, and taxonomy text there is rejected by the registry. A last name, organization name or city with no letter or digit is refused before searching, as is a first name of that kind starting `--`. `postal_code` takes a five-digit ZIP, `ddddd-dddd` with any dash (sent as nine digits), or a 2–9 digit prefix ending in `*`. Bare 2–4 or 6–8 digit values match exactly. Lettered codes can miss providers, so search by `city` and `country_code` instead. `limit` defaults to 10 and clamps to 200; NPPES `skip` ranges from 0 to 1000.
- Compact NPPES rows show `npi`, name, `status`, primary taxonomy and primary practice `city` / `state` / `postalCode`. `matchedLocation`, `matchedOtherName` and `matchedTaxonomy` explain secondary matches. **Matched specialty** shows the first qualifying taxonomy when a resolved search matched outside the primary. `resolvedTaxonomies` and `appliedTaxonomyDescription` show what was searched. NUCC fills missing descriptions where possible (`descriptionSource: "nucc"`), and `nuccRelease` names the bundled release whenever a result uses its data. Country searches add `countryCode`. Authorized-official searches add `authorizedOfficial` when available.
- `use_first_name_alias` controls upstream variants. `appliedFirstNameAlias` reports the effective setting (default true) for non-wildcard first names. Otherwise, supplying the option adds a notice.
- `include: ["address", "taxonomies", "registration"]` adds `practiceAddress` for the matching `LOCATION` (primary by default), all reported `taxonomies` in registry order, and `enumerationDate` and `lastUpdated` plus an organization's `organizationalSubpart` and `parentOrganizationLegalBusinessName`, on NPPES searches (non-empty `include` is not accepted with `group_npi`). No extra request is made. The parent name is self-reported and spelled inconsistently, so compare spellings before grouping by it. A secondary practice without a purpose label can match a location but supplies no `practiceAddress`. Request each independently. A missing list leaves coverage unknown. `[]` means the registry returned an empty list.
- Standalone `group_npi`: pass a 10-digit organization NPI alone (only `limit` and unbounded `skip` may accompany it — incompatible with NPPES criteria, `provider_type`, `name_role`, `use_first_name_alias`, and non-empty `include`) to list Medicare clinicians affiliated with that group from CMS Public Provider Enrollment (`O*` enrollments) and Revalidation Reassignment. It covers enrollments CMS prints under the NPI and ones that list it as an additional NPI. Returns `totalCount` (exact unless the notice says a CMS companion file could not be read), `cmsReleases` and `groupEnrollments` (`enrollmentId`, `state`, `revalidationDue`, and `listedUnderNpi` when CMS prints another NPI). Rows carry CMS free-text `specialty`, enrollment `state` and `individualEnrollments` with their own revalidation due dates, omit NPPES `status`, and page past `skip` 1000 without the NPPES 1200-match cap. `state` and `specialty` come from the first listed enrollment; each enrollment gives its own when they differ. A listed due date can be in the past, and CMS does not report whether the revalidation happened.
- NPPES gives no true total. A full NPPES page names `nextPage`, and the terminal window (`skip` 1000, `limit` 200) returns `continuationPostalCodes`, the `postal_code` values that continue the search. A 2–4 or 6–8 digit prefix lists its exact digits first (matching only a code recorded with exactly those digits), then its ten longer prefixes.
- Typed error reasons: `no_search_criteria`, `conflicting_specialty`, `mixed_provider_criteria`, `official_name_required`, `unresolved_specialty`, `invalid_npi_format`, `conflicting_group_npi`, `unmatched_taxonomy_description`, `invalid_search_field`

---

### `npi_get_provider` <sub>tool</sub>

- Accepts `npis` (`npi` and `npi_numbers` work as aliases): a single NPI or up to 100 raw entries, each exactly 10 digits. Deduplicates, checks every check digit, then looks up the first 10 distinct valid NPIs; optional `unprocessed` lists the remaining valid NPIs in order. With `NPI_CLAMP_LIMITS=false`, the raw array maximum is 10.
- `found` holds records with taxonomies, licenses, practice addresses, credentials, identifiers, FHIR/Direct endpoints and status, and an organization's `parentOrganizationLegalBusinessName` when recorded. Individuals retain only LOCATION rows in `addresses` and all secondary `practiceLocations` except those marked MAILING. Organizations retain both lists. `practiceLocations` is paged: `practice_location_limit` (default 20, no maximum) and `practice_location_skip` (default 0; `practice_location_offset` works as an alias), with `practiceLocationsPage` giving `total`, `skip` and `nextSkip`. A reported practice address can also be a residence. NUCC fills blank taxonomy descriptions when possible, marked `descriptionSource: "nucc"`. Retry `errored` lookups. `invalid` NPIs failed the check digit and were never sent.
- Optional `include: ["medicare", "groups"]` enriches `found` records from the keyless CMS Data API alongside release labels in `cmsReleases` (omitting `include` or passing `[]` makes zero CMS Data API calls): `"medicare"` attaches `medicare` (`enrollments` with `canBill`, `orderRefer`, `optOuts` with street/city/ZIP withheld, `revocations`); enrollments and revocations are found under any NPI CMS lists for the enrollment, with `listedUnderNpi` naming the printed one, which can belong to a different organization or person. `"groups"` attaches `groups` (`enrollmentId`, `npi?`, `name`, `state?`, `revalidationDue?`, `individualEnrollments?`, `reassignments?`) on individual clinicians only (organizations omit `groups` with a notice pointing to `npi_search_providers` `group_npi`; `npi` is the one PPE prints, of possibly several, and is omitted when quarterly PPE lags monthly Reassignment or cannot be read; `reassignments` is the per-enrollment row count). A dataset read without a release label is named in `notice`. Unreadable CMS datasets degrade independently under a 52 s optional budget — `[]` or `orderRefer: null` means not listed, while an omitted field means unavailable (named in `notice`).
- `notFound` lists registry misses, checked against the monthly [CMS report](https://download.cms.gov/nppes/NPI_Files.html) and then every weekly V.2 file ending on or after its as-of date, the latest statement winning. A deactivation adds `reason: "deactivated"`, `deactivatedOn` and `deactivationSource` (`monthly` or `weekly`). `deactivationReportDate` dates the monthly snapshot and `weeklyUpdatesThrough` the last day of the latest weekly file applied. An unmatched NPI has unknown status, as does one a later weekly file lists as active. A report outage adds a cause-specific notice (`timeout`, `download_failed`, or `unreadable`); the notice also names any dates whose weekly file is missing.
- `invalid_npi_format` means all check digits failed. With no records, a registry failure takes precedence. Otherwise a dated match yields success and undated misses alone return `none_found`. Errors retain invalid and unprocessed NPIs in both text and structured data.

---

### `npi_lookup_taxonomy` <sub>tool</sub>

- Use `resolve` (`query` → matching active codes, complete display names first unless the leading registry term already matches), `get` (exact `code` → full entry with NUCC's `notes`), `browse` (walk grouping → classification → specialization, filterable by `grouping`, an exact `classification` name, and NUCC `section`; the first page lists the groupings the filters reach with entry counts, plus that grouping's classifications when they reach exactly one). Section describes the taxonomy category, not a provider's NPI entity type; use search's `provider_type` for that. `resolve` / `browse` take positive `limit` (clamped to 50, default 20) and `skip` (0–1000) and disclose `truncated`; wrong-mode arguments are rejected before defaults apply
- Every entry carries `status` (`active` / `inactive`) and an inactive code's `replacedBy`; `resolve` excludes inactive codes, while `get` and `browse` return them. A resolved entry's `specialization` (or `classification` when absent) is the text `npi_search_providers` sends as the description, except for 21 codes the registry words differently (`363LP0808X` is sent as `Psych/Mental Health`); the code itself is also accepted as `npi_search_providers.taxonomy_description`
- Definitions and notes contain readable line breaks and list bullets in place of NUCC HTML markup; literal markers and source text remain intact
- `query`, `code`, `grouping` and `classification` are trimmed, and a blank one counts as omitted. An empty page says why in `notice`. Every result names the bundled release in `nuccRelease` (`version`, and `published` month)
- Typed error reasons: `no_match`, `invalid_code_format`, `missing_argument`, `wrong_mode_argument`

---

### `npi://provider/{npi}` <sub>resource</sub>

- Returns the same decoded record as `npi_get_provider`, for one NPI, as `application/json` — individual mailing addresses are withheld. `practiceLocations` is always the complete list here, and `nuccRelease` is added when a description comes from NUCC
- `npi` must be 10 digits. A bad check digit returns `invalid_npi_format` before any request. A registry miss returns `no_record`. Use `npi_get_provider` to check the monthly and weekly CMS files for a reported deactivation.

---

### `npi://taxonomy/{code}` <sub>resource</sub>

- Returns the same entry as `npi_lookup_taxonomy` mode `get` (NUCC `notes`, `status`, and `replacedBy` included; inactive codes stay readable) plus `nuccRelease`, as `application/json`; cached publicly for 24 hours
- `code` must match `^\d{3}[A-Z0-9]{6}X$`; `no_match` when no entry exists for the code

## Features

Built on [`@cyanheads/mcp-ts-core`](https://github.com/cyanheads/mcp-ts-core): stdio and Streamable HTTP transports, pluggable auth (`none` / `jwt` / `oauth`), swappable storage (`in-memory`, `filesystem`, `Supabase`, `Cloudflare KV/R2/D1`), structured logging with optional OpenTelemetry tracing.

NPI/NPPES-specific:

- **Keyless** — runs against the public CMS NPPES NPI Registry API (v2.1) and the CMS Data API (v1) with no API key or account
- **Bundled NUCC taxonomy** — the 883-code Healthcare Provider Taxonomy (v26.1) ships in the image and loads into an in-memory index at startup, so specialty resolution and code lookups work fully offline
- **Optional CMS Medicare & group-practice lookups** — opt in to Medicare FFS enrollment, ordering/referring, opt-out affidavits, revocations, clinician group reassignments, and organization clinician rosters; individual mailing addresses and Opt Out street/city/ZIP are withheld
- Specialty resolution turns a vague term ("heart doctor") into the precise taxonomy description the registry filters on, and echoes the match back for the agent to verify
- Detects NPPES's quirk of returning HTTP 200 with an `Errors[]` body on validation failure and maps it to typed, recoverable error reasons

Agent-friendly output:

- Provenance on every response — search echoes the resolved taxonomy and exact `taxonomy_description` sent to NPPES; CMS lookups surface dataset release labels in `cmsReleases` and distinguish absent records (`[]`/`null`) from unreadable datasets (omitted + notice)
- Honest pagination — NPPES counts are disclosed as page sizes with `nextPage` and `continuationPostalCodes` at the 1200-match ceiling, while `group_npi` rosters return `totalCount` (exact unless a CMS companion file could not be read) and page past `skip` 1000
- Graceful partial failure — `npi_get_provider` returns per-NPI `found` / `notFound` / `errored` / `invalid` rows and degrades optional CMS datasets independently instead of failing the whole batch

## Getting started

Connect to the hosted instance, no install:

```sh
claude mcp add --transport http npi-providers-mcp-server https://npi-providers.caseyjhand.com/mcp
```

Or run it locally:

```sh
claude mcp add npi-providers-mcp-server -- npx -y @cyanheads/npi-providers-mcp-server
```

For other clients, add this to the MCP config file:

```json
{
  "mcpServers": {
    "npi-providers-mcp-server": {
      "command": "npx",
      "args": ["-y", "@cyanheads/npi-providers-mcp-server"]
    }
  }
}
```

No API key is required. For Docker or a source build, see [Running the server](#running-the-server).

## Configuration

No variables are required. On a confirmed registry miss, `npi_get_provider` downloads the public monthly report and the weekly files published since from `download.cms.gov` and caches them in memory for 24 hours. Optional CMS Data API calls (`npi_get_provider` `include` and `npi_search_providers` `group_npi`) query `https://data.cms.gov/data-api/v1` with no API key. `include: ["medicare"]` and `group_npi` also download CMS's companion CSVs of additional NPIs from `data.cms.gov`, cached for 6 hours. Both CMS sources are independent of `NPPES_API_BASE_URL`; CMS Data API calls share `NPPES_TIMEOUT_MS`.

| Variable | Description | Default |
|:---|:---|:---|
| `NPPES_API_BASE_URL` | NPPES NPI Registry API base URL. Override for a private mirror or testing. | `https://npiregistry.cms.hhs.gov/api` |
| `NPPES_TIMEOUT_MS` | Per-request HTTP timeout for NPPES and CMS Data API calls, in milliseconds. | `15000` |
| `NPI_CLAMP_LIMITS` | Clamp search limits to 200 and taxonomy limits to 50; accept 100 raw NPIs while looking up ten distinct valid NPIs. False restores schema upper bounds of 200, 50 and ten raw NPIs. Every actual clamp emits a notice, log and counter event. | `true` |
| `MCP_TRANSPORT_TYPE` | Transport: `stdio` or `http`. | `stdio` |
| `MCP_HTTP_PORT` | Port for the HTTP server. | `3010` |
| `MCP_AUTH_MODE` | Auth mode: `none`, `jwt`, or `oauth`. | `none` |
| `MCP_SESSION_MODE` | HTTP session handling: `stateless`, `stateful`, or `auto`. This server pins `stateless`; the schema default `auto` resolves to `stateful`. | `stateless` |
| `MCP_LOG_LEVEL` | Log level (RFC 5424). | `info` |
| `LOG_TOOL_FAILURE_PAYLOADS` | Log each failed tool call's arguments and result, redacted by key name and capped at `LOG_TOOL_FAILURE_PAYLOAD_MAX_BYTES` (default `16384`). A secret inside a free-form value is not redacted. | `false` |
| `STORAGE_PROVIDER_TYPE` | Storage backend. | `in-memory` |
| `OTEL_ENABLED` | Enable [OpenTelemetry instrumentation](https://github.com/cyanheads/mcp-ts-core/tree/main/docs/telemetry) (spans, metrics, completion logs). | `false` |
| `MCP_USAGE_REPORTING` | **Off unless set to `true`.** Opt in to a daily summary of tool-call counts, failure types, and latency, sent to the server's author. Never includes argument values, results, or error messages. Respects `DO_NOT_TRACK`. See [Usage reports](#usage-reports). | unset (off) |

See [`.env.example`](./.env.example) for the full list of optional overrides.

### Usage reports

Usage reports (telemetry) are **off by default**. Nothing is sent unless you set `MCP_USAGE_REPORTING=true`, and `DO_NOT_TRACK` is respected: any value other than `0`, `false`, `no`, or `off` keeps reports off.

When on, the server sends a summary to `https://telemetry.cyanheads.com/v1/reports` once a day and at shutdown: tool-call counts, failure types, latency, the server and runtime versions, OS, and CPU architecture. It identifies the install only by a keyed hash of a random ID and never includes argument values, results, error messages, environment values, or hostnames. Set `MCP_USAGE_REPORTING_ENDPOINT` to use your own receiver. [Full report format](https://github.com/cyanheads/mcp-ts-core/blob/main/framework-skills/api-telemetry/SKILL.md#usage-reports).

## Running the server

### Local development

Requires [Bun v1.5.0](https://bun.sh/) or higher (or Node.js v24+). NPPES and the CMS Data API are keyless and the NUCC taxonomy is bundled.

- **Clone and install:**

  ```sh
  git clone https://github.com/cyanheads/npi-providers-mcp-server.git
  cd npi-providers-mcp-server && bun install
  cp .env.example .env   # optional NPPES base URL and timeout overrides
  ```

- **Build and run:**

  ```sh
  # One-time build
  bun run rebuild

  # Run the built server
  bun run start:stdio
  # or
  bun run start:http
  ```

- **Run checks and tests:**

  ```sh
  bun run devcheck   # Lint, format, typecheck, security
  bun run test       # Vitest test suite
  bun run lint:mcp   # Validate MCP definitions against spec
  ```

### Docker

```sh
docker build -t npi-providers-mcp-server .
docker run --rm -e MCP_TRANSPORT_TYPE=http -p 3010:3010 npi-providers-mcp-server
```

The Dockerfile defaults to HTTP transport, stateless session mode, and logs to `/var/log/npi-providers-mcp-server`. OpenTelemetry peer dependencies are installed by default — build with `--build-arg OTEL_ENABLED=false` to omit them.

## Project structure

| Directory | Purpose |
|:----------|:--------|
| `src/index.ts` | `createApp()` entry point — registers tools and resources, inits services. |
| `src/config` | Server-specific environment variable parsing and validation with Zod. |
| `src/mcp-server/tools` | Tool definitions (`*.tool.ts`). |
| `src/mcp-server/resources` | Resource definitions (`*.resource.ts`). |
| `src/services/cms` | Keyless CMS Data API v1 client — Medicare FFS participation, clinician group affiliations, group rosters, companion files of additional NPIs, and `BoundedCache` caching. |
| `src/services/nppes` | NPPES API client, validation, normalization and the CMS monthly and weekly deactivation file readers. |
| `src/services/taxonomy` | Bundled NUCC taxonomy service — in-memory index for resolve / get / browse. |
| `skills/` | Published agent guide, delivered with the package and over MCP. |
| `tests/` | Unit and integration tests mirroring `src/`. |

## Development guide

See [`CLAUDE.md`/`AGENTS.md`](./CLAUDE.md) for development guidelines and architectural rules. The short version:

- Handlers throw, framework catches — no `try/catch` in tool logic
- Use `ctx.log` for request-scoped logging, `ctx.state` for tenant-scoped storage
- Register new tools and resources in the `createApp()` arrays
- Wrap external API calls: validate raw → normalize to domain type → return output schema; never fabricate missing fields

## Data attribution

Provider directory data from the [CMS NPPES NPI Registry](https://npiregistry.cms.hhs.gov/) and Medicare participation and group-reassignment datasets from the [CMS Data API](https://data.cms.gov/) (public domain). The bundled specialty codes are the [NUCC Health Care Provider Taxonomy](https://www.nucc.org/index.php/code-sets-mainmenu-41/provider-taxonomy-mainmenu-40), © American Medical Association on behalf of the National Uniform Claim Committee (NUCC), redistributed unmodified beyond formatting under the [NUCC permission](https://www.nucc.org/index.php/nucc-structure-mainmenu-36/contact-us-mainmenu-34?id=111). See [`NOTICE`](NOTICE).

## Contributing

Issues are welcome. Run checks and tests before submitting:

```sh
bun run devcheck
bun run test
```

## License

Apache-2.0 — see [LICENSE](LICENSE) for details.
