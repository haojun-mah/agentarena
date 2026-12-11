# Orchestrator's own measurements (independent of sub-agents)

## 1. The CI failure on every PR is a REAL, PRE-EXISTING repo defect
`gh pr checks` on #2/#3/#5/#9 all report `test: fail`. Cause (from the CI log of run 48310941095):
```
packages/arena typecheck: src/cli.ts(6,39): error TS2307: Cannot find module '@agentarena/arena'
                          src/cli.ts(7,68): error TS2307: Cannot find module '@agentarena/arena'
                          src/cli.ts(158,42): error TS2307: Cannot find module '@agentarena/arena'
Exit status 2
```
This is caused by `packages/arena/src/cli.ts` importing its OWN package (`import { runSpec, type RunSink } from "@agentarena/arena"` at :6-7, used at :158) while
`packages/arena/tsconfig.typecheck.json` maps only `@agentarena/schema` → `../schema/src/index.ts` (no self-map for `@agentarena/arena`), and
`packages/arena/package.json` `exports.types` points at `./dist/index.d.ts`. CI runs `pnpm typecheck` BEFORE `pnpm build`, so `dist/` does not exist and tsc cannot resolve the self-import.

**It is not introduced by any PR under review**: `git diff --name-only origin/main...origin/<branch>` for #2/#3/#5/#9 shows ZERO files touching `packages/arena/tsconfig*` or `packages/arena/src/cli.ts`. main itself fails: `gh run list --branch main` → last two runs (5397c50 `docs: spec for the arena…`, 8f00c3e `arena: composed research-loop specs…`) both `failure`; `f56bdc1` (before the arena package landed) is `success`.

**Proof the fix is one line.** Add the self-map in `packages/arena/tsconfig.typecheck.json`:
```json
"paths": {
  "@agentarena/schema": ["../schema/src/index.ts"],
  "@agentarena/arena": ["./src/index.ts"]
}
```
Measured in review-pr3 worktree: `pnpm --filter @agentarena/arena run typecheck` → exit 0; then the full `pnpm run typecheck` → **all 5 projects Done, exit 0**. Reverted after the test (`git status --porcelain` empty).
As-is control in the same worktree: `pnpm run typecheck` (no dist) → the same 3 × TS2307 → `Failed`. So the defect is real and the fix is complete.

Severity call: **MUST-FIX for the repo (a CI gate is red), but NOT attributable to any reviewed PR** — it must be fixed on `main` first (or in whichever PR the coordinator merges first), otherwise every merge keeps CI red and "reviews pass" can never be demonstrated. This is a merge-ordering finding, not a per-PR finding.

## 2. The four PRs DO merge, but #5 × #9 conflict in `packages/schema/src/index.ts`
Built an integration worktree `/tmp/review/integration` at `main 5397c50` and merged in order #3 → #5 → #2 → #9:
- `origin/agentarena/self-improve` (#3): clean, no conflicts.
- `origin/agentarena/self-improve-2` (#5): clean, no conflicts.
- `origin/agentarena/rust-poc` (#2): clean, no conflicts.
- `origin/agentarena/rust-core` (#9): **CONFLICT (content) in `packages/schema/src/index.ts`**, plus auto-merges in `apps/viewer/src/lib/api.ts` and `packages/schema/src/index.ts`.

Why: #5 replaces the schema index barrel's explicit list (it adds `MAX_LOOP_PASSES`, `loopPasses`, `nodeLimit`, `nextEdgeCycles` from its expanded `packages/schema/src/arena.ts`), while #9 adds `export * from "./turns.js";` to the same barrel. Both rewrote the same 8 lines. Conflict text:
```
<<<<<<< HEAD                              (from #5)
export { MAX_LOOP_PASSES, SPEC_NODE_KINDS, defaultResearchSpec, executionOrder,
         loopPasses, nodeLimit, nextEdgeCycles, validateSpec } from "./arena.js";
=======                                   (from #9)
export * from "./turns.js";
export { SPEC_NODE_KINDS, defaultResearchSpec, executionOrder, validateSpec } from "./arena.js";
>>>>>>> origin/agentarena/rust-core
```
Trivial resolution (keep both sides' intent) — I applied it and committed:
```ts
export * from "./types.js";
export * from "./ids.js";
export * from "./tree.js";
export * from "./turns.js";
export {
  MAX_LOOP_PASSES, SPEC_NODE_KINDS, defaultResearchSpec, executionOrder,
  loopPasses, nodeLimit, nextEdgeCycles, validateSpec,
} from "./arena.js";
export type { ArenaSpec, SpecEdge, SpecIssue, SpecNode, SpecNodeKind } from "./arena.js";
```
Verified `loopPasses|nodeLimit|nextEdgeCycles` are `export`ed from #5's `packages/schema/src/arena.ts` (:262, :281, :441) and `MAX_LOOP_PASSES` at :24, so nothing is dropped.

**Post-merge gate results on the fully-merged tree (`/tmp/review/integration`, commit `edfaefa`):**
- `pnpm install --prefer-offline` OK
- `pnpm -r --filter './packages/**' run build` → exit 0
- `pnpm run typecheck` → all 5 projects Done, **exit 0**
- `pnpm -r --no-bail run test` → **schema 75, arena 34, pi-trace 33, viewer 22, server 41 = 205 tests, 0 failures**
- `pnpm --filter @agentarena/viewer build` → exit 0, `dist/assets/index-C4PbSfnn.css` 29.51 kB, `index-Dfm-kpCd.js` 485.96 kB
- `cargo test --manifest-path agentarena-core/Cargo.toml` → 5 + 21 + 6 + 18 = **50 pass**; `--manifest-path agentarena/Cargo.toml` → **12 pass**. Total 62, unchanged by the merge.
- `rust-poc` untouched by the merged tree (identical to #2's copy).

So the four branches are content-compatible; only the barrel needs hand-resolving, and merging #2 after #9 (or vice versa) is a no-op on `rust-poc/` because the tree is byte-identical.

## 3. Merge-order recommendation
#3 → #5 → #2 → #9, resolving the barrel conflict at #9 (or merge #9 first and let #5's barrel edit conflict instead — either way one hand-merge of 8 lines). The pre-existing `packages/arena` typecheck defect should be fixed on `main` first so CI actually goes green.
