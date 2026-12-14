## graphify

This project has a knowledge graph at graphify-out/ with god nodes, community structure, and cross-file relationships.

Rules:
- For codebase questions, first run `graphify query "<question>"` when graphify-out/graph.json exists. Use `graphify path "<A>" "<B>"` for relationships and `graphify explain "<concept>"` for focused concepts. These return a scoped subgraph, usually much smaller than GRAPH_REPORT.md or raw grep output.
- If graphify-out/wiki/index.md exists, use it for broad navigation instead of raw source browsing.
- Read graphify-out/GRAPH_REPORT.md only for broad architecture review or when query/path/explain do not surface enough context.
- After modifying code, run `graphify update .` to keep the graph current (AST-only, no API cost).

## Rules and what enforces them

Each rule here is enforced by a check that fails when it is broken. When a correction repeats, add the check before the row.

| Rule | Enforced by |
| --- | --- |
| A watch consumer that applies events alone holds exactly the registry's devices; no two of its devices share an address; two printers never merge; a heard printer is listed; `DeviceSeen` keeps its throttle | `test/registry.model.test.ts` in `pnpm test`, and `scripts/registry-model-mutants.mjs` in CI, which proves the check still catches each past registry bug. See `.claude/skills/verify-registry/SKILL.md` |
| Every registry event is made by `Registry.#report`, which also records it as the device's last report | `registry-report-only` in `scripts/lint.mjs` (`pnpm lint`, CI) |
| `Registry.add` returns every event an observation causes, in the order to apply them | Its return type; there is no other way to get them |
