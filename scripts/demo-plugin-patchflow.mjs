import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  copyFileSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, sep } from "node:path";

const [target, output, mode, ...extra] = process.argv.slice(2);
if (!target || !output || (mode && mode !== "--no-winner") || extra.length)
  throw new Error(
    "Usage: node scripts/demo-plugin-patchflow.mjs <repo> <output.patch> [--no-winner]",
  );

const repository = realpathSync(target);
const parent = relative(repository, realpathSync(dirname(output)));
if (!isAbsolute(parent) && parent !== ".." && !parent.startsWith(".." + sep))
  throw new Error("Pick a demo patch path outside the source checkout.");

const home = mkdtempSync(join(tmpdir(), "patchflow-demo-"));
const plugin = join(
  import.meta.dirname,
  "../.internal/patchflow/plugins/codex-security",
);
try {
  // Only the executable behind app-server is synthetic. Start the bundled
  // skill helper with fresh credentials, state and role workspaces.
  const codex = join(home, "patchflow-app-server.mjs");
  copyFileSync(
    join(import.meta.dirname, "fixtures/patchflow-app-server.mjs"),
    codex,
  );
  const stdout = execFileSync(
    process.execPath,
    [
      join(plugin, "skills/patchflow/generate.mjs"),
      repository,
      join(repository, "finding.md"),
    ],
    {
      encoding: "utf8",
      maxBuffer: Infinity,
      env: {
        HOME: home,
        PATH: process.env.PATH,
        TMPDIR: home,
        CODEX_HOME: join(home, "codex"),
        CODEX_SECURITY_STATE_DIR: join(home, "state"),
        CODEX_CLI_PATH: codex,
        CODEX_API_KEY: "synthetic-offline-demo",
        PATCHFLOW_DEMO: home,
        PATCHFLOW_DEMO_MODE: mode,
      },
    },
  );
  const proposal = JSON.parse(stdout);
  const calls = readFileSync(join(home, "turns.jsonl"), "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
  const count = (schema) =>
    calls.filter((call) => call.schema === schema).length;
  const counts = {
    solvers: count("SolverReport"),
    reviews: count("ReviewResult"),
    judges: count("AgenticBatchRatings"),
  };
  assert.deepEqual(counts, { solvers: 2, reviews: 6, judges: 1 });
  assert.equal(new Set(calls.map((call) => call.pid)).size, 9);
  assert.equal(proposal.status, mode ? "failed" : "accepted");
  if (proposal.status === "accepted")
    writeFileSync(output, proposal.candidate.output.patch, {
      flag: "wx",
      mode: 0o600,
    });
  console.log(
    JSON.stringify({
      ...counts,
      failures: 0,
      winner: proposal.candidate?.patch_id ?? null,
      score: proposal.rating?.score ?? null,
      commit: proposal.commit,
      status: proposal.status,
    }),
  );
} finally {
  rmSync(home, { recursive: true, force: true });
}
