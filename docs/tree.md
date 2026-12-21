# npi-providers-mcp-server - Directory Structure

Generated on: 2026-12-21 01:33:28

```text
npi-providers-mcp-server/
├── .claude-plugin/
│   └── plugin.json
├── .codex-plugin/
│   ├── mcp.json
│   └── plugin.json
├── .github/
│   ├── ISSUE_TEMPLATE/
│   │   ├── bug_report.yml
│   │   ├── config.yml
│   │   └── feature_request.yml
│   ├── workflows/
│   │   └── codeql.yml
│   ├── CODE_OF_CONDUCT.md
│   ├── CONTRIBUTING.md
│   ├── FUNDING.yml
│   └── SECURITY.md
├── .vscode/
│   ├── extensions.json
│   └── settings.json
├── changelog/
│   ├── 0.1.x/
│   ├── 0.2.x/
│   ├── 0.3.x/
│   ├── 0.4.x/
│   ├── 0.5.x/
│   └── template.md
├── docs/
│   └── design.md
├── framework-skills/
│   ├── add-app-tool/
│   │   └── SKILL.md
│   ├── add-prompt/
│   │   └── SKILL.md
│   ├── add-resource/
│   │   └── SKILL.md
│   ├── add-service/
│   │   └── SKILL.md
│   ├── add-skill/
│   │   └── SKILL.md
│   ├── add-test/
│   │   └── SKILL.md
│   ├── add-tool/
│   │   └── SKILL.md
│   ├── api-auth/
│   │   └── SKILL.md
│   ├── api-canvas/
│   │   └── SKILL.md
│   ├── api-config/
│   │   └── SKILL.md
│   ├── api-context/
│   │   └── SKILL.md
│   ├── api-errors/
│   │   └── SKILL.md
│   ├── api-linter/
│   │   └── SKILL.md
│   ├── api-mirror/
│   │   └── SKILL.md
│   ├── api-services/
│   │   ├── references/
│   │   │   ├── graph.md
│   │   │   ├── llm.md
│   │   │   └── speech.md
│   │   └── SKILL.md
│   ├── api-telemetry/
│   │   └── SKILL.md
│   ├── api-testing/
│   │   └── SKILL.md
│   ├── api-utils/
│   │   ├── references/
│   │   │   ├── formatting.md
│   │   │   ├── parsing.md
│   │   │   └── security.md
│   │   └── SKILL.md
│   ├── api-workers/
│   │   └── SKILL.md
│   ├── code-simplifier/
│   │   └── SKILL.md
│   ├── design-mcp-server/
│   │   └── SKILL.md
│   ├── field-test/
│   │   └── SKILL.md
│   ├── git-wrapup/
│   │   └── SKILL.md
│   ├── maintenance/
│   │   └── SKILL.md
│   ├── orchestrations/
│   │   ├── workflows/
│   │   │   ├── field-test-fix.md
│   │   │   ├── fix-wrapup-release.md
│   │   │   ├── greenfield-build.md
│   │   │   └── maintenance-release.md
│   │   └── SKILL.md
│   ├── polish-docs-meta/
│   │   ├── references/
│   │   │   ├── agent-protocol.md
│   │   │   ├── package-meta.md
│   │   │   ├── readme.md
│   │   │   └── server-json.md
│   │   └── SKILL.md
│   ├── release-and-publish/
│   │   └── SKILL.md
│   ├── release-pr-review/
│   │   └── SKILL.md
│   ├── report-issue-framework/
│   │   └── SKILL.md
│   ├── report-issue-local/
│   │   └── SKILL.md
│   ├── security-pass/
│   │   └── SKILL.md
│   ├── setup/
│   │   └── SKILL.md
│   ├── techniques/
│   │   ├── references/
│   │   │   └── outline-on-overflow.md
│   │   └── SKILL.md
│   └── tool-defs-analysis/
│       └── SKILL.md
├── scripts/
│   ├── build-changelog.ts
│   ├── build.ts
│   ├── check-dependency-specifiers.ts
│   ├── check-docs-sync.ts
│   ├── check-framework-antipatterns.ts
│   ├── check-skill-versions.ts
│   ├── check-skills-sync.ts
│   ├── clean-mcpb.ts
│   ├── clean.ts
│   ├── devcheck.ts
│   ├── generate-taxonomy-data.ts
│   ├── install-otel.ts
│   ├── lint-mcp.ts
│   ├── lint-packaging.ts
│   ├── list-skills.ts
│   ├── nucc-taxonomy-csv.ts
│   ├── prune-musl-packages.ts
│   ├── release-github.ts
│   └── tree.ts
├── skills/
│   └── npi-providers-guide/
│       └── SKILL.md
├── src/
│   ├── config/
│   │   └── server-config.ts
│   ├── mcp-server/
│   │   ├── prompts/
│   │   │   └── definitions/
│   │   ├── resources/
│   │   │   └── definitions/
│   │   │       ├── provider.resource.ts
│   │   │       └── taxonomy.resource.ts
│   │   ├── tools/
│   │   │   └── definitions/
│   │   │       ├── get-provider.tool.ts
│   │   │       ├── lookup-taxonomy.tool.ts
│   │   │       └── search-providers.tool.ts
│   │   ├── heading-text.ts
│   │   ├── npi-check-digit.ts
│   │   ├── provider-taxonomy.ts
│   │   └── search-window.ts
│   ├── services/
│   │   ├── nppes/
│   │   │   ├── deactivation-report.ts
│   │   │   ├── deactivation-workbook.ts
│   │   │   ├── nppes-service.ts
│   │   │   ├── other-name-match.ts
│   │   │   ├── taxonomy-match.ts
│   │   │   └── types.ts
│   │   └── taxonomy/
│   │       ├── data/
│   │       │   └── nucc_taxonomy_261.csv
│   │       ├── taxonomy-data.ts
│   │       ├── taxonomy-service.ts
│   │       └── types.ts
│   ├── utils/
│   │   └── limit-clamp.ts
│   └── index.ts
├── tests/
│   ├── fuzz/
│   │   ├── format-readback.fuzz.test.ts
│   │   └── nppes-response.fuzz.test.ts
│   ├── helpers/
│   │   └── markdown-readback.ts
│   ├── integration/
│   │   ├── correctness-boundaries.integration.test.ts
│   │   ├── nppes-live.integration.test.ts
│   │   └── startup-config.integration.test.ts
│   ├── mcp-server/
│   │   ├── resources/
│   │   │   ├── provider.resource.test.ts
│   │   │   └── taxonomy.resource.test.ts
│   │   └── tools/
│   │       ├── get-provider.tool.test.ts
│   │       ├── lookup-taxonomy.tool.test.ts
│   │       └── search-providers.tool.test.ts
│   ├── prompts/
│   ├── resources/
│   ├── scripts/
│   │   └── nucc-taxonomy-csv.test.ts
│   ├── services/
│   │   ├── nppes/
│   │   │   ├── deactivation-report.test.ts
│   │   │   └── nppes-service.test.ts
│   │   └── taxonomy/
│   │       └── taxonomy-service.test.ts
│   ├── smoke/
│   │   └── public-surface.smoke.test.ts
│   ├── tools/
│   └── utils/
│       └── limit-clamp.test.ts
├── .dockerignore
├── .env.example
├── .gitattributes
├── .gitignore
├── .mcpbignore
├── AGENTS.md
├── biome.json
├── bun.lock
├── bunfig.toml
├── CHANGELOG.md
├── CITATION.cff
├── CLAUDE.md
├── devcheck.config.json
├── Dockerfile
├── LICENSE
├── manifest.json
├── mcp.json
├── NOTICE
├── package.json
├── plugin.json
├── README.md
├── server.json
├── tsconfig.build.json
├── tsconfig.json
├── tsconfig.scripts.json
└── vitest.config.ts
```

_Note: This tree excludes files and directories matched by .gitignore and default patterns._
