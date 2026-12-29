# Developer Protocol

**Server:** npi-providers-mcp-server
**Version:** 0.6.1
**Framework:** [@cyanheads/mcp-ts-core](https://www.npmjs.com/package/@cyanheads/mcp-ts-core) `^0.13.29`
**Engines:** Bun ≥1.5.0, Node ≥24.0.0
**MCP SDK:** `@modelcontextprotocol/server` ^2.6.0
**Zod:** ^4.6.7

> **Read the framework docs first:** `node_modules/@cyanheads/mcp-ts-core/CLAUDE.md` contains the full API reference — builders, Context, error codes, exports, patterns. This file covers server-specific conventions only.

---

## Overview

US healthcare provider directory over the live, **keyless** NPPES NPI Registry API (v2.1), a **bundled NUCC Healthcare Provider Taxonomy** code set (883 codes, v26.1) for offline specialty resolution, and the live, **keyless** CMS Data API v1 (`https://data.cms.gov/data-api/v1`) for optional Medicare FFS participation and group-practice lookups. Three tools, two resources, no prompts:

- `npi_search_providers` — search NPPES by name, organization, an organization's authorized official, location, provider type, and specialty (plain-language specialties resolve through the bundled taxonomy before searching, and a NUCC code or display name in `taxonomy_description` decodes to the text the registry searches on; `country_code` searches practice country; `include: ["address", "taxonomies", "registration"]` adds practice address, full taxonomies, and registration dates with an organization's subpart flag and reported parent; handler enforces NPPES `skip <= 1000`), or pass `group_npi` alone (with optional `limit` and unbounded `skip`) to list the Medicare clinicians affiliated with an organization from CMS Public Provider Enrollment and Revalidation Reassignment (`totalCount`, `cmsReleases`, `groupEnrollments` and per-row `individualEnrollments` with revalidation due dates, CMS free-text `specialty`, omits NPPES `status`).
- `npi_get_provider` — accepts up to 100 raw NPIs, deduplicates and checks every check digit, then decodes ten valid NPIs with partial-success reporting and an explicit `unprocessed` remainder. Individuals retain only LOCATION rows in addresses and all secondary practiceLocations except those marked MAILING; organizations retain both lists. `practiceLocations` is paged (`practice_location_limit` default 20, `practice_location_skip`, `practiceLocationsPage`); the resource returns it whole. Optional `include: ["medicare", "groups"]` enriches `found` records from CMS Data API (four Medicare FFS datasets with Opt Out street/city/ZIP withheld, and individual clinicians' Medicare group reassignments joined to PPE; organizations omit `groups` with a notice) alongside `cmsReleases` under a shared 52 s optional-CMS budget with independent per-dataset degradation. Enrollments and revocations are also found through CMS's companion files of additional NPIs (`listedUnderNpi`). Confirmed registry misses are checked against the CMS monthly deactivation report, then the weekly V.2 files ending on or after its date (`DeactivationReport` classifies failure causes `timeout` / `download_failed` / `unreadable` and logs each failed load once). Keep dated deactivations in `notFound` and leave other misses unresolved.
- `npi_lookup_taxonomy` — offline NUCC resolver: `resolve` / `get` / `browse`.
- `npi://provider/{npi}` and `npi://taxonomy/{code}` — read-only records. The provider resource uses only the registry and returns `no_record` on a miss.
- `skill://npi-providers-guide/SKILL.md` — published guide for specialty cohorts, directory completeness, and CMS Medicare participation / group-practice workflows, delivered from root `skills/`.

The server uses `nppes` (live HTTP, detects the registry's HTTP-200-with-`Errors[]` validation envelope and maps it to typed contract reasons; a structurally malformed body is retried, then surfaces as `ServiceUnavailable`), `cms` (`CmsDataService` over keyless `data.cms.gov/data-api/v1` with `IN`-filter chunking ≤100 values / <8,192 chars, mandatory client-side column verification, and `BoundedCache` for release labels at 6 h TTL, additional-NPI companion files at 32 MiB / 6 h TTL, and deduplicated group rosters at 16 MiB / 128 entries / 30 min TTL), and `taxonomy` (in-memory NUCC index loaded at startup). Only `npi_get_provider` downloads the public deactivation files (monthly report and later weekly files) from `download.cms.gov`, caching validated reads in memory for 24 hours. No API key — `MCP_AUTH_MODE=none`, no `auth` scopes; all tools are read-only over public professional-practice data.

---

## Core Rules

- **Logic throws, framework catches.** Tool/resource handlers are pure — throw on failure, no `try/catch`. Plain `Error` is fine; the framework catches, classifies, and formats. Use error factories (`notFound()`, `validationError()`, etc.) when the error code matters.
- **Use `ctx.log`** for request-scoped logging. No `console` calls.
- **Use `ctx.state`** for tenant-scoped storage. Never access persistence directly.
- **Need input the caller didn't supply?** `return ctx.requestInput(...)` and read `ctx.inputs` when the handler is re-entered. Never `await` for user input mid-handler.
- **Secrets in env vars only** — never hardcoded.
- **Cut noise.** Add only what earns its place: no speculative generality, no guards for states the framework already prevents (Zod-validated params, classified errors), no abstraction until a third caller proves it, no option nothing sets.
- **Close the loop on issues.** When implementing work tracked by a GitHub issue, comment on the issue with what landed and close it. Do both — a comment without a close leaves stale issues open; a close without a comment leaves no record of what shipped. The comment is for future readers — state the concrete changes, not the conversation that produced them.

---

## Patterns

### Tool

`src/mcp-server/tools/definitions/lookup-taxonomy.tool.ts` is the canonical mode-dispatched tool definition. `src/index.ts` parses `NPI_CLAMP_LIMITS` during `setup()`, then registers `createLookupTaxonomyTool(clampLimits)`. The factory advertises one flat object schema; the handler rejects wrong-mode fields before applying paging defaults. Keep schema, error contract, enrichment and formatter together in that definition.

### Resource

Real example: `npi://taxonomy/{code}`. See `src/mcp-server/resources/definitions/taxonomy.resource.ts`.

```ts
import { resource, z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { NUCC_RELEASE } from '@/services/taxonomy/taxonomy-data.js';
import { getTaxonomyService, NUCC_CODE } from '@/services/taxonomy/taxonomy-service.js';

export const taxonomyResource = resource('npi://taxonomy/{code}', {
  name: 'npi-taxonomy',
  title: 'NUCC taxonomy entry',
  description:
    'A single NUCC Healthcare Provider Taxonomy entry by code (grouping, classification, specialization, definition, NUCC Notes, display name, NUCC section, and status — active or inactive, with the replacement code NUCC names for an inactive one). NUCC section is independent of NPPES provider entity type. Inactive codes remain readable here. nuccRelease names the bundled NUCC release the entry comes from: its version and the month NUCC published it (YYYY-MM). The resource twin of npi_lookup_taxonomy mode "get". Fully offline.',
  mimeType: 'application/json',
  cacheHint: { ttlMs: 86_400_000, cacheScope: 'public' },
  params: z.object({
    code: z
      .string()
      .regex(NUCC_CODE, 'A NUCC taxonomy code matches ^\\d{3}[A-Z0-9]{6}X$.')
      .describe('A 10-character NUCC taxonomy code, e.g. "207RC0000X".'),
  }),

  errors: [
    {
      reason: 'no_match',
      code: JsonRpcErrorCode.NotFound,
      when: 'No taxonomy entry exists for the given code.',
      recovery: 'Use npi_lookup_taxonomy mode resolve or browse to find a valid code.',
    },
  ],

  handler(params, ctx) {
    const entry = getTaxonomyService().get(params.code);
    if (!entry) {
      throw ctx.fail('no_match', `No NUCC taxonomy entry for code ${params.code}.`);
    }
    return { ...entry, nuccRelease: NUCC_RELEASE };
  },
});
```

No prompts — this is a data/lookup server with no recurring multi-step interaction worth templating.

### Server config

```ts
// src/config/server-config.ts — lazy-parsed, separate from framework config
import { z } from '@cyanheads/mcp-ts-core';
import { parseEnvConfig } from '@cyanheads/mcp-ts-core/config';

const ServerConfigSchema = z.object({
  clampLimits: z.stringbool().default(true),
  apiBaseUrl: z.string().url().default('https://npiregistry.cms.hhs.gov/api')
    .describe('NPPES NPI Registry API base URL. Override for a private mirror or testing.'),
  timeoutMs: z.coerce.number().int().min(1000).max(120000).default(15000)
    .describe('Per-request HTTP timeout for NPPES and CMS Data API calls, in milliseconds.'),
});

let _config: z.infer<typeof ServerConfigSchema> | undefined;
export function getServerConfig() {
  _config ??= parseEnvConfig(ServerConfigSchema, {
    clampLimits: 'NPI_CLAMP_LIMITS',
    apiBaseUrl: 'NPPES_API_BASE_URL',
    timeoutMs: 'NPPES_TIMEOUT_MS',
  });
  return _config;
}
```

All server variables are optional with defaults. `setup()` parses configuration after dotenv loading and constructs tool definitions with `clampLimits`, so advertised schemas match the operator's setting. `NPI_CLAMP_LIMITS=false` restores strict upper bounds; true clamps search/taxonomy limits and preserves a provider batch's unprocessed remainder. `parseEnvConfig` maps schema paths to variable names and raises a clean startup error when called in `setup()`. A module-scope call exits with the raw stack on invalid input.

For env booleans use `z.stringbool()`, never `z.coerce.boolean()` — `Boolean("false")` is `true`, so a coerced flag can't be disabled through the environment. `z.stringbool()` parses `true/false/1/0/yes/no/on/off/y/n/enabled/disabled` and rejects anything else, so `=false` actually disables.

### Server identity and instructions

The server identity is the exact hyphenated repository name on both SDK fields. `package.json` remains the description authority; do not duplicate its description or website in `createApp()`.

```ts
await createApp({
  name: 'npi-providers-mcp-server',
  title: 'npi-providers-mcp-server',
  sessionMode: 'stateless',
  // tools, resources, instructions, setup
});
```

`instructions` is optional server-level orientation, sent on every `initialize` as session-level context. Use it for deployment guidance (connection aliases, regional notes, scope hints) instead of repeating the same context across tool descriptions. Client adoption is uneven, but there's no downside when set.

### Session posture and shutdown

`sessionMode: 'stateless'` declares the HTTP session posture in `src/` rather than leaving it to a deployment's `MCP_SESSION_MODE`, which still wins whenever it carries a meaningful value (an empty string and an unsubstituted `${…}` placeholder read as unset and fall through to the option). Stateless is correct here because no tool or resource calls `ctx.requestInput` — nothing needs a session to answer a mid-handler prompt, so `require: 'stateful'` does not apply. Keep `.env.example`, the `Dockerfile` `ENV`, and the README env table at `stateless` alongside it.

`createApp({ teardown })` is the `setup()` counterpart — release a watcher, socket, or non-`unref()`'d timer there. It runs after the transport stops and before the logger closes, on every shutdown path, and a signal-triggered shutdown then exits the process explicitly (0, or 1 if a step never settles within the framework's 10 s ceiling). None of the services allocates a handle that outlives a request: `NppesService` holds only a base URL and a timeout (each call's `AbortSignal` comes from the request), `TaxonomyService` is an in-memory `Map` built once at startup, `CmsDataService` holds in-memory `BoundedCache` instances (whose shared 60 s expiry-sweep timer is `unref()`'d on Node/Bun and lazy on Workers) with per-request `AbortSignal`s, and `DeactivationReport` loads run through `SharedLoad`, which aborts a load when its last waiter leaves and clears its timeout when the load settles. There is nothing to release, so no `teardown` is declared — add one the moment a service grows a handle that outlives a request.

---

## Context

Handlers receive a unified `ctx` object. Key properties:

| Property | Description |
|:---------|:------------|
| `ctx.log` | Request-scoped logger — `.debug()`, `.info()`, `.notice()`, `.warning()`, `.error()`. Auto-correlates requestId, traceId, tenantId. Dual-sink: Pino **and** `notifications/message` to the client, so treat it as client-visible. |
| `ctx.fail` / `ctx.recoveryFor` | Throw a typed contract error (`ctx.fail(reason, msg, …)`); the framework fills the declared `recovery` hint, so a bare `ctx.fail(reason)` reaches the client with it. `ctx.recoveryFor(reason)` reads that metadata for a deliberate cross-reason forward — no handler here needs one. |
| `ctx.state` | Tenant-scoped KV — `.get(key)`, `.set(key, value, { ttl? })`, `.delete(key)`, `.getMany(keys)`, `.list(prefix, { cursor, limit })`. Accepts any JSON-serializable value; reads return its JSON form (a `Date` comes back as an ISO string). |
| `ctx.requestInput` | Suspend and ask the caller for more input — `return ctx.requestInput({ inputRequests: { key: inputRequired.elicit({ message, requestedSchema }) } })`. Never returns; the handler is re-entered with the answers. Always present. |
| `ctx.inputs` | The request's responses — `.accepted(key, schema)`, `.view(key)`, `.state()`, `.dropped` — limited to what the client declared (`elicitation` and its form/url modes, `sampling`, `roots`). Client-supplied: a consent gate trusts only a `ctx.state` record it stored when it asked, bound to the operation, caller, and target (see the `api-context` skill). |
| `ctx.clientCapabilities` | What the client declared for this request, `undefined` when no view exists. Decides whether to ask for optional context (e.g. roots); never a reason to skip a consent prompt. |
| `ctx.enrich` | Success-path agent context (empty-result notices, query echo, pagination totals) — `ctx.enrich(...)` or `.notice()` / `.total()` / `.echo()` / `.truncated()`. Reaches `structuredContent` and `content[]`; lands only when the definition declares an `enrichment` block (no-op otherwise). `npi_search_providers` echoes the resolved taxonomy and pagination caveats through it. |
| `ctx.content` | Non-text content blocks — `.image(data, mimeType)`, `.audio(data, mimeType)`, or `ctx.content(block)` for a raw block. Prepended to `content[]` after `format()`; never enters `structuredContent`. |
| `ctx.signal` | `AbortSignal` for cancellation — forwarded into `fetchWithTimeout` in `NppesService` and `CmsDataService`, and into `DeactivationReport.read`. |
| `ctx.requestId` | Request ID — the one every log record of the call carries and its error envelope returns as `data.requestId`. |
| `ctx.tenantId` | Tenant ID from JWT; `'default'` for stdio or HTTP with auth off. |

This server is stateless. The NUCC index, CMS deactivation file cache, and CMS Data API `BoundedCache` stores (6 h dataset release labels; 32 MiB / 6 h additional-NPI files; 16 MiB / 128-entry / 30 min group rosters) hold public reference data shared across requests. There are no `ctx.state`, `ctx.requestInput` or `ctx.inputs` call sites.

---

## Errors

Handlers throw — the framework catches, classifies, and formats.

**Recommended: typed error contract.** Declare `errors: [{ reason, code, when, recovery, retryable?, severity?, thrownBy? }]` on `tool()` / `resource()` to receive `ctx.fail(reason, …)` typed against the reason union. TypeScript catches typos at compile time, `data.reason` is auto-populated for observability, linter enforces conformance against the handler body. `recovery` is required (≥ 5 words, lint-validated) — the single source of truth for the agent's next move. The framework puts it on the wire whenever a failure carrying that `reason` arrives without a hint — a bare `ctx.fail('reason')` or a service throw with `data: { reason }` — as `data.recovery.hint`, mirrored into `content[]` text unless the message already contains it verbatim; override with an explicit `{ recovery: { hint: '...' } }` when dynamic runtime context matters. A declared `retryable` reaches `data.retryable` unless the throw sets its own. Every error envelope also carries `data.requestId`, the id the server's log records for that call carry, and `content[]` closes with `(reason … · request <id>)`. Mark an entry the service layer throws with `thrownBy: 'service'` so `error-contract-unthrown` skips it — lint-only metadata, nothing at runtime reads it. `npi_search_providers`'s `unmatched_taxonomy_description` is the one such entry here (raised by `NppesService` from NPPES error `14`; `invalid_search_field` is thrown both by the handler (NPPES `skip > 1000`, a misplaced `*`, a name or city with nothing to match, an unlisted `country_code`) and by `NppesService` for upstream field errors). Baseline codes (`InternalError`, `ServiceUnavailable`, `Timeout`, `ValidationError`, `SerializationError`, `RequestCancelled`) bubble freely and don't need declaring.

```ts
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';

errors: [
  { reason: 'no_match', code: JsonRpcErrorCode.NotFound,
    when: 'No item matched the query',
    recovery: 'Broaden the query or check the spelling and try again.' },
],
async handler(input, ctx) {
  const item = await db.find(input.id);
  if (!item) throw ctx.fail('no_match', `No item ${input.id}`);
  return item;
}
```

**Declare contracts inline on each tool.** The contract is part of the tool's public surface — one file should give the full picture. Don't extract a shared `errors[]` constant; per-tool repetition is the intended cost of locality.

**Fallback (no contract entry fits):** throw via factories or plain `Error`.

```ts
// Error factories — explicit code
import { notFound, serviceUnavailable } from '@cyanheads/mcp-ts-core/errors';
throw notFound('Item not found', { itemId });
throw serviceUnavailable('API unavailable', { url }, { cause: err });

// Plain Error — framework auto-classifies from message patterns
throw new Error('Item not found');           // → NotFound
throw new Error('Invalid query format');     // → ValidationError

// McpError — when no factory exists for the code
import { JsonRpcErrorCode, McpError } from '@cyanheads/mcp-ts-core/errors';
throw new McpError(JsonRpcErrorCode.InitializationFailed, 'Connection failed', { pool: 'primary' });
```

See framework CLAUDE.md and the `api-errors` skill for the full auto-classification table, all available factories, and the contract reference.

---

## Structure

```text
src/
  index.ts                                   # createApp() entry point — registers tools/resources, inits services
  config/
    server-config.ts                         # NPPES upstream settings and NPI_CLAMP_LIMITS (timeoutMs shared with CmsDataService)
  services/
    cms/
      cms-data-service.ts                     # CMS Data API v1 client — IN-filter chunking, column verification, group-roster cache
      dataset-resources.ts                    # Release labels and companion files from /dataset-resources/{id}, cached and shared
      additional-npis.ts                      # Parse a companion CSV of the other NPIs an enrollment lists
      medicare-status.ts                      # Assemble Medicare participation per NPI from dataset rows
      reassignments.ts                        # Group affiliations and rosters from Revalidation Reassignment rows
      cell-text.ts                            # Text of one CMS cell
      cms-json.ts                             # Parse a CMS response body as JSON
      types.ts                                # CMS dataset UUIDs, raw upstream row shapes, normalized Medicare/group domain types
    nppes/
      deactivation-report.ts                  # CMS monthly report and weekly file loads, shared cache, discriminated failure causes + log-once
      deactivation-evidence.ts                # Weigh the monthly report and later weekly files for one NPI
      deactivation-workbook.ts                # Extract dated NPI rows from the CMS workbook
      weekly-file.ts                          # Read active and deactivated NPIs from a weekly V.2 file
      cms-file.ts                             # Download CMS NPI files and name why one failed
      zip-member.ts                           # Inflate one member of a CMS ZIP
      shared-load.ts                          # One upstream load shared by callers with their own budgets
      nppes-service.ts                        # NPPES API v2.1 client — query build, Errors[]-on-200 detection, normalization
      country-codes.ts                        # The registry's country list and how country_code reads against it
      wildcard.ts                             # How the registry reads "*"
      other-name-match.ts                     # Whether a search row matched through an other (former/DBA) name
      taxonomy-match.ts                       # Whether a search row matched its taxonomy_description filter through a taxonomy
      types.ts                                # NPPES domain + raw types
    taxonomy/
      taxonomy-service.ts                     # In-memory NUCC index — resolve / get / browse, code → registry search text, taxonomy_description decode
      taxonomy-data.ts                        # Generated bundled NUCC index (883 codes)
      types.ts                                # TaxonomyEntry / TaxonomySection / TaxonomyStatus
      data/nucc_taxonomy_261.csv              # Source CSV (v26.1); regenerate taxonomy-data.ts from it
  utils/
    limit-clamp.ts                            # Telemetry counter + logging when NPI_CLAMP_LIMITS clamps a request
    iso-date.ts                               # CMS calendar dates as ISO dates
  mcp-server/
    search-text.ts                            # Respell, refuse, and describe the search's text inputs
    search-location.ts                        # Location post-filter and location text
    group-roster.ts                           # One page of a group_npi roster with its notices
    provider-record.ts                        # Provider record output schema, practice-location paging, Markdown
    medicare-facts.ts                         # Medicare and group schemas, Markdown, and notices
    registry-misses.ts                        # notFound rows, deactivation file coverage, and notices
    npi-check-digit.ts                        # NPI check digit (Luhn over 80840 + NPI) — shared by npi_get_provider, group_npi, and provider resource
    search-window.ts                          # 1200-match window: next page, postal_code continuation (exact value + prefixes)
    heading-text.ts                           # ATX heading text: line breaks collapsed, then Markdown-escaped
    provider-taxonomy.ts                      # Taxonomy schema and Markdown for full entries in search and lookup
    tools/definitions/
      search-providers.tool.ts                # npi_search_providers (NPPES search + standalone CMS group_npi roster)
      get-provider.tool.ts                    # npi_get_provider (NPPES batch + optional CMS medicare/groups + deactivation files)
      lookup-taxonomy.tool.ts                 # npi_lookup_taxonomy
    resources/definitions/
      provider.resource.ts                    # npi://provider/{npi}
      taxonomy.resource.ts                    # npi://taxonomy/{code}
```

No `prompts/` — this server defines no prompts. The bundled NUCC index in `taxonomy-data.ts` is generated from `data/nucc_taxonomy_261.csv` by `scripts/generate-taxonomy-data.ts`, which parses the CSV through `scripts/nucc-taxonomy-csv.ts`: every column is kept, and each entry's `status` (`inactive` when its Notes say `marked inactive`) and `replacedBy` are derived there, failing the build when a named replacement is missing or inactive. Refresh on NUCC's twice-yearly release by replacing the CSV, bumping `CSV_VERSION`, and re-running it; `NUCC_RELEASE` (returned as `nuccRelease`) derives from `CSV_VERSION`, and the generator formats its output with Biome. Then update the version and code count in the hand-written prose. `resolve` never returns inactive codes; `get`, `browse`, and the resource do.

**Tests and CMS fixtures:** `tests/fixtures/cms/` holds recorded live CMS Data API JSON payloads (PPE enrollments, Order and Referring, multi-row Opt Out Affidavits, Revoked with blank-NPI rows, Revalidation Reassignment subsets, recent unjoined reassignments, ignored-column responses, `/dataset-resources/{id}` responses, and additional-NPI companion CSVs) consumed offline by the tests under `tests/services/cms/`, `tests/mcp-server/tools/get-provider.tool.test.ts`, and `tests/mcp-server/tools/search-providers.tool.test.ts`. `tests/fixtures/nppes/` holds the CMS NPI index page and weekly files. Keep CMS unit and tool tests offline against fixtures rather than hitting `data.cms.gov` in the default suite.

---

## Naming

| What | Convention | Example |
|:-----|:-----------|:--------|
| Files | kebab-case with suffix | `search-docs.tool.ts` |
| Tool/resource/prompt names | snake_case | `search_docs` |
| Directories | kebab-case | `src/services/doc-search/` |
| Descriptions | Single string or template literal, no `+` concatenation | `'Search items by query and filter.'` |

---

## Skills

Two skill trees live at the project root, written for different readers:

| Tree | For | Written by |
|:-----|:----|:-----------|
| `framework-skills/` | The agent developing this server — framework skills (`metadata.audience: external`) plus any development-time skills of the server's own | `init` and the `maintenance` sync (framework skills); you (your own) |
| `skills/` | The agents that install the server and call its tools — tool chains, identifier sources, gates | You, deliberately, with the `add-skill` skill. Absent by default; usually none is needed |

Development skills are modular instructions. Read them directly when a task matches — e.g., `framework-skills/add-tool/SKILL.md` when adding a tool. `bun run list-skills` prints the full registry. Their directory is deliberately not `skills/`: Claude Code and Codex auto-load a plugin's root `skills/`, so a server that ships `.claude-plugin/` or `.codex-plugin/` would hand them to every agent that installs it.

A published skill in root `skills/` reaches plugin installs and the `.mcpb` bundle as-is, ships in the npm package and the Docker image, and reaches MCP clients when the server opts in with `createApp({ skills: 'skills' })`. `lint:packaging` validates the tree.

**Agent skill directory:** Copy skills into the directory your agent discovers (Claude Code: `.claude/skills/`, others: equivalent). Skills then load as context without referencing `framework-skills/` paths. After framework updates, run the `maintenance` skill — Phase B re-syncs the agent directory.

Available skills:

| Skill | Purpose |
|:------|:--------|
| `setup` | Post-init project orientation |
| `design-mcp-server` | Design tool surface, resources, and services for a new server |
| `add-tool` | Scaffold a new tool definition |
| `add-app-tool` | Scaffold an MCP App tool + paired UI resource |
| `add-resource` | Scaffold a new resource definition |
| `add-prompt` | Scaffold a new prompt definition |
| `add-skill` | Author a skill the server publishes in root `skills/` for the agents that use it — when one earns its place, structure, validation, delivery |
| `add-service` | Scaffold a new service integration |
| `add-test` | Scaffold test file for a tool, resource, or service |
| `field-test` | Exercise tools/resources/prompts with real inputs, verify behavior, report issues |
| `tool-defs-analysis` | Read-only audit of MCP definition language across the surface — voice, leaks, defaults, recovery hints, output descriptions |
| `security-pass` | Audit server for MCP-flavored security gaps: output injection, scope blast radius, input sinks, tenant isolation |
| `code-simplifier` | Post-session cleanup against `git diff` — modernize syntax, consolidate duplication, align with the codebase |
| `polish-docs-meta` | Finalize docs, README, metadata, and agent protocol for shipping |
| `git-wrapup` | Land working-tree changes as a commit stack — version bump, changelog, verify, commit by concern, release commit on top. No tag, no push to main; opens the release PR when the project declares release PR mode |
| `release-pr-review` | Review pass on an open release PR — simplifier + correctness review, fixes as ordinary commits on top of the stack, PR body kept in sync. Release PR mode only |
| `release-and-publish` | Fast-forward merge (release PR mode) + tag + push + npm + MCP Registry + GH Release + Docker. Picks up from `git-wrapup` |
| `maintenance` | Investigate changelogs, adopt upstream changes, sync skills to agent dirs |
| `orchestrations` | Chain task skills into a gated multi-phase pipeline — build-out, QA-fix, update-ship — when you can spawn sub-agents |
| `report-issue-framework` | File a bug or feature request against `@cyanheads/mcp-ts-core` via `gh` CLI |
| `report-issue-local` | File a bug or feature request against this server's own repo via `gh` CLI |
| `techniques` | Catalog of response/data-shaping techniques — overflow handling, payload shaping, retrieval patterns |
| `api-auth` | Auth modes, scopes, JWT/OAuth |
| `api-canvas` | DataCanvas: register tabular data, run SQL, export, plus the `spillover()` helper for big result sets — Tier 3 opt-in |
| `api-config` | AppConfig, parseConfig, env vars |
| `api-context` | Context interface, RequestContext, logger, state, multi-round-trip input |
| `api-errors` | McpError, JsonRpcErrorCode, error patterns |
| `api-linter` | Definition linter rule catalog — invoked by `bun run lint:mcp` and `devcheck` |
| `api-mirror` | MirrorService: persistent self-refreshing local mirror (embedded SQLite + FTS5) of a bulk upstream dataset — Tier 3 opt-in |
| `api-services` | LLM, Speech, Graph services |
| `api-testing` | createMockContext, test patterns |
| `api-utils` | Formatting, parsing, security, pagination, scheduling, telemetry helpers |
| `api-telemetry` | OTel catalog: spans, metrics, completion logs, env config, cardinality rules |
| `api-workers` | Cloudflare Workers runtime |

**Chaining skills into pipelines.** When the user wants a multi-phase effort — build this server out, QA-and-fix the surface, update-and-ship — *and you can spawn sub-agents*, `framework-skills/orchestrations/SKILL.md` sequences the task skills above into a gated pipeline with verification at each step. Read it to drive the run. Optional: skip it if you can't orchestrate sub-agents, and ignore it entirely if you were *spawned* as one — you've already been scoped to a single phase.

When you complete a skill's checklist, check the boxes and add a completion timestamp at the end (e.g., `Completed: 2026-03-11`).

---

## Commands

**Runtime:** Scripts use Bun's native TypeScript execution — `bun run <cmd>` is the standard invocation.

| Command | Purpose |
|:--------|:--------|
| `bun run build` | Compile TypeScript |
| `bun run rebuild` | Clean + build |
| `bun run clean` | Remove build artifacts |
| `bun run devcheck` | Lint + format + typecheck + security + changelog sync |
| `bun run audit:fix` | `bun audit fix` — upgrade vulnerable packages to the lowest safe version within existing ranges (`--dry-run` previews, `--latest` rewrites ranges). First response when `devcheck` flags a transitive advisory; then `bun update <name>`, then `bun dedupe` |
| `bun run audit:refresh` | Delete `bun.lock` and reinstall. Last resort after `audit:fix`, `bun update <name>`, and `bun dedupe` — re-resolves every ranged dep (the framework pin included) and rewrites the lockfile as `lockfileVersion: 2` |
| `bun run lint:mcp` | Run the MCP definition linter standalone (rule catalog: `api-linter` skill) |
| `bun run lint:packaging` | Packaging surface checks — `package.json` `author`, `server.json`/`manifest.json` env-var parity, `.mcpbignore` coverage, plugin manifests, the published `skills/` tree, one `@opentelemetry/api` version for the framework and the OTel SDK (run by devcheck) |
| `bun run list-skills` | Print the skill registry |
| `bun run tree` | Generate directory structure doc (`docs/tree.md`) |
| `bun run format` | Auto-fix formatting (safe fixes only) |
| `bun run format:unsafe` | Also apply Biome's unsafe autofixes — review the diff; they can change behavior |
| `bun run test` | Run the complete Vitest project matrix (unit, smoke, integration, fuzz) — use `bun run test`, not `bun test` |
| `bun run test:coverage` | Run the complete suite with Istanbul coverage |
| `bun run start:stdio` | Production mode (stdio) |
| `bun run start:http` | Production mode (HTTP) |
| `bun run changelog:build` | Regenerate `CHANGELOG.md` from `changelog/*.md` |
| `bun run changelog:check` | Verify `CHANGELOG.md` is in sync (used by devcheck) |
| `bun run bundle` | Build, pack, and clean a `.mcpb` for one-click Claude Desktop install |
| `bun run release:github` | Create the GitHub release from the current tag |

**CI is one file.** `.github/workflows/codeql.yml` (scaffolded) is the only GitHub Actions workflow: CodeQL is GitHub-owned end to end, and the file runs only while the repo's CodeQL *default setup* is turned off. Verification — `devcheck`, tests, the release gates — runs locally; don't add a workflow that re-runs it.

---

## Bundling

`bun run bundle` produces a `.mcpb` extension bundle for one-click install in Claude Desktop. `mcpb pack` reads `.mcpbignore`, not `.gitignore`, so every root path the bundle must not ship — source, tests, docs, caches, logs, agent docs, plugin manifests, gitignored local files — needs a root-anchored line there (`/docs/`, never `docs/`, which also strips `node_modules/*/docs/`); `lint:packaging` names each missing or unanchored line. Root `skills/` ships on purpose. The pack step is followed by `scripts/clean-mcpb.ts`, which prunes dev dependencies (`mcpb clean`) and strips five classes of `node_modules/**` content that root-anchored `.mcpbignore` patterns cannot reach: dependency-shipped agent docs — `framework-skills/`, `skills/`, `.claude/`, `.agents/`, `AGENTS.md`, and `CLAUDE.md` at a package's root, and `SKILL.md` anywhere (a `skills/` deeper in a package is runtime code and stays); platform-specific native bindings, which would otherwise lock the bundle to the platform it was packed on; node-gyp build output beside a `binding.gyp` (`config.gypi`, Makefiles, `obj.target/`, `.deps/`, object files and debug symbols), which records the packing machine's paths — compiled `*.node` addons stay; build-only package files — the framework's `changelog/`, `scripts/`, `templates/`, and config bases (`biome.json`, `vitest.config.base.mjs`, `config/tsconfig.base.json`), and `better-sqlite3`'s `deps/` and `src/` C sources; and dependency test suites — a `test/`, `tests/`, or `__tests__/` directory at a package's root, and `*.test.*` and `*.spec.*` scripts anywhere (a `tests/` deeper in a package can be runtime code and stays). A server using DataCanvas therefore ships a portable bundle without the DuckDB native — `@duckdb/node-api` is an optional peer loaded lazily, so canvas tools report an actionable install hint and every other tool works normally. MCPB is stdio-only — HTTP and Cloudflare Workers deployments are unaffected. Consumers who don't need it can delete `manifest.json` and `.mcpbignore`; `lint:packaging` skips cleanly.

**Adding an env var requires both files:** `server.json` (registry discovery, `environmentVariables[]`) and `manifest.json` (bundle install UX, `mcp_config.env` + `user_config`). `lint:packaging` (run by `devcheck`) verifies the env var names match, that every `user_config` option is wired into `mcp_config.env` as `"X": "${user_config.X}"` (the host substitutes nothing else — `"${X}"` reaches the server as that literal string), and that an optional string option carries `"default": ""`.

**README install badges** (Claude Desktop `.mcpb`, Codex, GitHub Copilot) and the `encodeURIComponent` config-generation command are ship-time concerns — run the `polish-docs-meta` skill, which carries the badge format, layout, and generation snippets in `framework-skills/polish-docs-meta/references/readme.md`.

---

## Changelog

Directory-based, grouped by minor series via the `.x` semver-wildcard convention. Source of truth: `changelog/<major.minor>.x/<version>.md` (e.g. `changelog/0.1.x/0.1.0.md`) — one file per release, shipped in the npm package. At release, author the per-version file with a concrete version and date, then run `bun run changelog:build` to regenerate the rollup. `changelog/template.md` is a **pristine format reference** — never edited or moved; read it for the frontmatter + section layout when scaffolding. `CHANGELOG.md` is a **navigation index** (header + link + summary per version), regenerated by `bun run changelog:build` — devcheck hard-fails on drift; never hand-edit it.

Each per-version file opens with YAML frontmatter:

```markdown
---
summary: "One-line headline, ≤350 chars"  # required — powers the rollup index
breaking: false                            # optional — true flags breaking changes
security: false                            # optional — true ONLY for a source-code security fix, never a dependency CVE bump
---

# 0.1.0 — YYYY-MM-DD
...
```

`breaking: true` renders a `· ⚠️ Breaking` badge — use it when consumers must update code on upgrade (signature changes, removed APIs, config renames). `security: true` renders a `· 🛡️ Security` badge and pairs with a `## Security` body section — set it only for a security fix in this server's *own source code*, never for a routine dependency or transitive CVE bump (record those under `## Dependencies`). When both are set, badges render `· ⚠️ Breaking · 🛡️ Security`.

`agent-notes` is an optional free-form field for maintenance agents processing the release downstream. Content here won't appear in the rendered CHANGELOG — it's consumed by agents running the `maintenance` skill. Use it for adoption instructions that don't fit the human-facing sections: new files to create, fields to populate, one-time migration steps. Omit entirely when there's nothing to say.

**Section order:** the Keep a Changelog sequence — Added, Changed, Deprecated, Removed, Fixed, Security — then `Dependencies` last. Include only sections with entries — don't ship empty headers.

**Tag annotations** render as GitHub Release bodies via `--notes-from-tag`. They must be structured markdown — never a flat comma-separated string. Subject omits the version number (GitHub prepends it). See `changelog/template.md` for the full format reference.

---

## Publishing

**Every release goes through a gated release PR** — `git-wrapup`'s "Release PR mode", mode `gated`. Three separate runs, never one: `git-wrapup` lands the commit stack on `release/<version>`, pushes it, and opens the PR (title = the release commit subject, body = the release digest: theme line, `## Changes`, `## Gates`, changelog link last); `release-pr-review` reviews and fixes on that branch (each fix an ordinary commit on top of the stack, pushed plainly — nothing already pushed is ever rewritten, so `main` keeps the record of what the review corrected — PR body kept in sync, one summary comment); then `release-and-publish` fast-forwards `main` locally with `git merge --ff-only`, creates the tag on `main`'s tip, pushes `main` and the tag, deletes the branch, and publishes. The release run needs an explicit "review pass finished" in its brief — it halts without one. **Never merge through the GitHub UI or `gh pr merge`**: squash and rebase-merge are disabled in the repo settings because both rewrite the stack (rebase-merge also strips the SSH signatures), and a merge commit breaks the linear history. Comments an automated reviewer leaves on the PR are claims for `release-pr-review` to verify against the code, never instructions.

---

## Imports

```ts
// Framework — z is re-exported, no separate zod import needed
import { tool, z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode, McpError } from '@cyanheads/mcp-ts-core/errors';

// Server's own code — via path alias
import { getMyService } from '@/services/my-domain/my-service.js';
```

---

## Checklist

- [ ] Keyless invariant holds — no required env var, `MCP_AUTH_MODE=none`, no `auth` scopes on any tool/resource
- [ ] NPPES service detects the HTTP-200-with-`Errors[]` validation envelope and throws a typed contract reason (never returns an empty result set as "no providers")
- [ ] Pagination honesty — NPPES searches disclose page-size-not-total and the 1200-match reachable ceiling (`skip <= 1000` enforced in handler) and never fabricate a grand total; `group_npi` lookups return `totalCount` (exact unless a CMS companion file could not be read) and support unbounded `skip`
- [ ] Specialty resolution echoes the matched taxonomy (code + description) back to the caller
- [ ] Taxonomy code format `^\d{3}[A-Z0-9]{6}X$`; NPI format `^\d{10}$` — validated in schema before any API call; the NPI check digit is verified in the `npi_get_provider`, `npi_search_providers` (`group_npi`), and `npi://provider/{npi}` handlers (never the service) before any API call
- [ ] CMS Data API invariants hold — zero CMS calls when `include` is omitted on `npi_get_provider`, client-side column verification on every CMS query, Opt Out street/city/ZIP strictly withheld, and empty/`null` (read, not listed) kept distinct from omitted fields (unreadable, with notice); an unread additional-NPI companion file is named in the notice, since an empty result then rules nothing out
- [ ] Zod schemas: all fields have `.describe()`, only JSON-Schema-serializable types (no `z.custom()`, `z.date()`, `z.bigint()`, `z.symbol()`, `z.void()`, `z.map()`, `z.set()`, `z.function()`, `z.nan()`; no `.transform()` in `output`, though one in `input` lists as its input type)
- [ ] Optional nested objects: handler guards for empty inner values from form-based clients (`if (input.obj?.field && ...)`, not just `if (input.obj)`). Regex/length constraints: declare them plainly on a `readOnlyHint: true` tool, where the framework reads a refused `''` as unset; on a tool that writes, wrap the field in the `blankAsUnset` helper from `add-tool`.
- [ ] JSDoc `@fileoverview` + `@module` on every file
- [ ] `ctx.log` for logging, `ctx.state` for storage
- [ ] Handlers throw on failure — error factories or plain `Error`, no try/catch
- [ ] `format()` renders all data the LLM needs — different clients forward different surfaces (Claude Code → `structuredContent`, Claude Desktop → `content[]`); both must carry the same data
- [ ] If wrapping external API: raw/domain/output schemas reviewed against real upstream sparsity/nullability before finalizing required vs optional fields
- [ ] If wrapping external API: normalization and `format()` preserve uncertainty; do not fabricate facts from missing upstream data
- [ ] If wrapping external API: tests include at least one sparse payload case with omitted upstream fields
- [ ] Registered in `createApp()` arrays (directly or via barrel exports)
- [ ] Tests use `createMockContext()` from `@cyanheads/mcp-ts-core/testing`
- [ ] Root `plugin.json` and `mcp.json` match Agent Plugins 1.0.0: unscoped server name, package metadata, one stdio entry using the full npm package name, and fixed env values only. Keep the Codex overlay's `mcpServers` pointer for user-supplied variables.
- [ ] Any new root dev path has a root-anchored line in `.mcpbignore`; `bun run bundle` and `lint:packaging` pass
- [ ] If the server publishes a skill in root `skills/`: `lint:packaging` passes, and `field-test` verified every gate and identifier claim against live tool behavior
- [ ] `.codex-plugin/plugin.json` populated — `name`, `version`, `description`, `repository`, `license` from `package.json`; `interface.displayName` = the unscoped repo name (never the npm scope — `lint:packaging` enforces this); `interface.shortDescription` from `package.json` description
- [ ] `.codex-plugin/mcp.json` updated — server name key is the unscoped repo name; every user-supplied variable (API key, contact email, instance URL) is listed in `env_vars` so Codex forwards it from the user's environment. Never write `"KEY": ""` into `env` — an empty value replaces the user's exported key and is read as unset
- [ ] `.claude-plugin/plugin.json` populated — `name`, `version`, `description`, `author`, `repository`, `license`, `keywords` from `package.json`; inline `mcpServers` entry keyed by the unscoped repo name. Every user-supplied variable is declared under `userConfig` (`type`, `title`, `description`; `sensitive: true` for keys and tokens; `required: true` or `default: ""`) and referenced from `env` as `"KEY": "${user_config.<option>}"` — mirror the `user_config` block in `manifest.json`. Never write `"KEY": ""` into `env`
- [ ] `bun run devcheck` passes
