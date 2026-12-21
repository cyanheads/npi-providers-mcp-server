---
name: npi-providers-guide
description: Select and verify specialty cohorts with npi_* tools. Use when a provider search needs an exact specialty, an ambiguous professional category, or a defensible completeness claim.
license: Apache-2.0
metadata:
  author: "cyanheads"
  version: "1.3"
---

## Scope

Use this guide to turn a specialty request into a checked set of NPI-enumerated providers. NPPES covers NPI holders; a registry search cannot establish a census of everyone practicing a profession.

## Gates

- Choose the intended profession and specialty before accepting the resolver's first candidate. Inspect the candidate's grouping, classification, and specialization: related terms can describe different professions or narrower specialties.
- Keep NUCC section separate from NPPES entity type. A taxonomy's Individual or Non-Individual section does not determine whether a registry record is an individual or an organization. Choose the entity type from the user's request and check the returned record.
- Check the full taxonomy list against the selected codes. NPPES matches a case-insensitive prefix of any classification or specialization, so a secondary taxonomy can explain a match (`matchedTaxonomy`). Free text such as `Family` also reaches Family Medicine. A resolved `specialty`, code or display name restricts results to `resolvedTaxonomies`, with classification codes covering the whole classification. Check newer codes individually. The server can retain one under a resolved classification when its prefix and description identify that classification.
- Establish search coverage before reporting a complete cohort or declaring a named provider absent. A narrowed query reaches a subset; it does not prove that omitted candidates do not exist.
- When a known NPI has no registry record, check `npi_get_provider` for a dated deactivation. Cite the report date alongside the deactivation date. Without a date, leave the status unknown.

## Core chain

Choose the relevant codes with `npi_lookup_taxonomy`. Pass each active code to `npi_search_providers` as `taxonomy_description` and request `include: ["taxonomies"]` to check the entire page in one call. Codes from `npi_get_provider` work too. An inactive code returns `unresolved_specialty` with its replacement when NUCC supplies one. If a requested taxonomy list is missing, leave membership unresolved.

## Workflows

For a shortlist, check identity, profession, specialty, and location. Request `address` in `include` to compare streets. When `matchedLocation` is present, `practiceAddress` belongs to that secondary practice while the row’s city, state, and ZIP describe the primary one. A secondary location without a `LOCATION` label may match without a `practiceAddress`. Use `npi_get_provider` to inspect other locations or identifiers. Individual mailing addresses are withheld. Organizations can include mailing addresses, so check the purpose before grouping by street.

For an exhaustive cohort, follow the search's returned pages and postal continuations, deduplicating by NPI across pages, postal branches, and specialty searches. Continue when the response offers another page even if location or resolved-code filtering left few visible rows. A continuation value without a `*` (the bare digits of the prefix being split) matches only a postal code recorded with exactly those digits, so an empty result for it ends that branch. Record unresolved branches rather than counting them as empty.

A saturated five-digit ZIP cannot be split losslessly into ZIP+4 prefixes: some practice addresses record only five digits. Postal partitioning also leaves unreached providers whose practice addresses all carry a blank postal code, or one with a letter, space, or hyphen in a position the split adds (most Canadian and UK). If either gap remains relevant to the requested cohort, report the retrieved set with its coverage limit; further narrowing does not establish completeness.
