#!/usr/bin/env node
// Offline stdio peer used only by the demo. It never executes fixture code.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  appendFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createInterface } from "node:readline";

assert.equal(process.argv[2], "app-server");
const profileId = "codex_security_patchflow";
const definition = process.argv.find((arg) =>
  arg.startsWith("permissions." + profileId + "="),
);
assert.ok(definition?.includes('":minimal" = "read"'));
assert.ok(!definition.includes('":root"'));
assert.ok(definition.includes("enabled = false"));
const solver = definition.includes('"write"');
const launchDirectory = process.cwd();
assert.equal(launchDirectory, process.env.CODEX_HOME);
const trust = process.argv.find((arg) => arg.startsWith("projects="));
const directory = JSON.parse(
  trust.match(/^projects=\{(.+)=\{trust_level="untrusted"\}\}$/)[1],
);
const root = basename(directory) === "repo" ? dirname(directory) : directory;
assert.ok(definition.includes(JSON.stringify(root)));
const profileMode = process.env.SYNTHETIC_PROFILE_MODE;
const profile = () => ({
  filesystem: {
    ":minimal": "read",
    [fileURLToPath(import.meta.url)]: { ".": "read" },
    [process.execPath]: { ".": "read" },
    [root]: { ".": solver ? "write" : "read" },
    ...(profileMode === "widened" && { ":root": "read" }),
  },
  network: { enabled: false },
});
for (const flag of [
  `default_permissions="${profileId}"`,
  "project_doc_max_bytes=0",
  "features.hooks=false",
  "notify=[]",
  'shell_environment_policy.inherit="core"',
  "shell_environment_policy.ignore_default_excludes=false",
  "allow_login_shell=false",
])
  assert.ok(process.argv.includes(flag), "Missing PatchFlow setting " + flag);
const home = process.env.PATCHFLOW_DEMO;
const configResponse = process.env.SYNTHETIC_CONFIG_RESPONSE
  ? JSON.parse(process.env.SYNTHETIC_CONFIG_RESPONSE)
  : undefined;
const sandboxResponse = process.env.SYNTHETIC_SANDBOX_RESPONSE;
const threadId = "demo-" + process.pid;
const turnId = "turn-1";
const send = (event) => console.log(JSON.stringify(event));
const completed = (item) =>
  send({ method: "item/completed", params: { threadId, turnId, item } });
let thread;

const owner = 'actor["id"] == document["owner_id"]';
const tenant = 'actor["tenant_id"] == document["tenant_id"]';
const source = (condition) =>
  `def can_read(actor, document):\n    return ${condition}\n`;
const fixed = source(owner + " and " + tenant);

function answer({ outputSchema, input }) {
  const schema = outputSchema.title;
  const data = input[0].text.split("Execution context (data):\n").at(-1);
  let context;
  if (data.startsWith("{")) {
    context = JSON.parse(data);
  } else {
    const file = JSON.parse(data.split("\n")[1]);
    assert.equal(dirname(dirname(file)), root);
    context = JSON.parse(readFileSync(file, "utf8"));
  }
  assert.equal(thread.ephemeral, true);
  assert.equal(solver, schema === "SolverReport");
  assert.equal(thread.permissions, profileId);
  assert.equal(thread.sandbox, undefined);
  const checkout = schema === "AgenticBatchRatings" ? "repo" : ".";
  assert.ok(!existsSync(join(checkout, ".git/objects/info/alternates")));
  execFileSync("git", ["-C", checkout, "cat-file", "-e", "HEAD^{tree}"]);
  appendFileSync(
    join(home, "turns.jsonl"),
    JSON.stringify({ schema, pid: process.pid }) + "\n",
  );

  if (schema === "SolverReport") {
    assert.ok(lstatSync("access.py").isFile());
    assert.equal(readFileSync("access.py", "utf8"), source(owner));
    if (process.env.SYNTHETIC_CORRECTION) {
      const file = ".codex/config.toml";
      const override = 'model = "from-checkout"\n';
      if (!context.deliverable_correction) {
        writeFileSync(file, override);
        return {
          outcome: "patch",
          pr_desc_md: null,
          summary: "Retry",
          checks: [],
          limitations: [],
        };
      }
      assert.equal(readFileSync(file, "utf8"), override);
      writeFileSync(file, "");
    }
    // Claim a unique proposal without depending on solver scheduling.
    const first = mkdirSync(join(home, "first"), { recursive: true });
    const proposed = first
      ? process.env.PATCHFLOW_DEMO_MODE
        ? source("False")
        : fixed
      : source(tenant);
    writeFileSync("access.py", proposed);
    const summary =
      proposed === fixed
        ? "Require both the owner ID and the tenant ID to match."
        : first
          ? "Deny all reads."
          : "Require the tenant ID to match.";
    assert.equal(context.pr_description_path, undefined);
    return {
      outcome: "patch",
      pr_desc_md: summary,
      summary,
      checks: [],
      limitations: ["Synthetic response, no tests run by the solver."],
    };
  }
  if (schema === "ReviewResult") {
    const contents = readFileSync("access.py", "utf8");
    assert.ok(
      readFileSync(context.candidate_patch_path, "utf8").includes("access.py"),
    );
    return {
      assessment_md:
        contents === fixed
          ? "The same-tenant owner retains access and cross-tenant reads fail."
          : contents === source(tenant)
            ? "A non-owner in the same tenant can still read."
            : "A legitimate owner can no longer read.",
    };
  }
  assert.equal(schema, "AgenticBatchRatings");
  const ratings = {};
  let selected_patch_id = null;
  for (const [id, candidate] of Object.entries(context.candidates)) {
    assert.deepEqual(Object.keys(candidate.reviews).sort(), [
      "behavior",
      "completeness",
      "maintainability",
    ]);
    const contents = readFileSync(
      join(candidate.repository_root, "access.py"),
      "utf8",
    );
    if (contents === fixed) selected_patch_id = id;
    ratings[id] = {
      score: contents === fixed ? 9 : 3,
      feedback: candidate.reviews.behavior.assessment_md,
    };
  }
  // Run the controller-generated Git inspection commands with no shell.
  for (const command of context.workspace_verification_command.split("\n")) {
    const [exe, ...args] = command.split(" ");
    assert.equal(exe, "git");
    completed({
      type: "commandExecution",
      command,
      cwd: process.cwd(),
      status: "completed",
      exitCode: 0,
      aggregatedOutput: execFileSync("git", args, { encoding: "utf8" }),
    });
  }
  return {
    ratings,
    selected_patch_id,
    justification: "Checked owner and tenant equality in both candidate trees.",
  };
}

for await (const line of createInterface({ input: process.stdin })) {
  const { method, id, params } = JSON.parse(line);
  if (configResponse || sandboxResponse || profileMode)
    appendFileSync(join(home, "requests.log"), method + "\n");
  if (method === "initialized") continue;
  if (method === "config/read" || method === "thread/start")
    assert.equal(
      params.cwd,
      dirname(root),
      "Configuration must load outside the role workspace",
    );
  if (method === "thread/start") {
    thread = params;
    assert.equal(thread.config["features.hooks"], false);
    assert.deepEqual(thread.config.notify, []);
    if (configResponse?.config?.model_providers?.custom?.auth)
      appendFileSync(
        join(home, "provider.jsonl"),
        JSON.stringify({
          launchDirectory,
          config: thread.config,
          cwd: thread.cwd,
        }) + "\n",
      );
  }
  if (method === "command/exec") {
    assert.equal(params.cwd, directory);
    assert.equal(params.permissionProfile, profileId);
    assert.equal(params.sandboxPolicy, undefined);
  }
  if (method === "turn/start") {
    assert.equal(params.permissions, profileId);
    assert.equal(params.cwd, directory);
    process.chdir(directory);
  }
  const replies = {
    initialize: {},
    "account/login/start": { type: "apiKey" },
    "config/read": {
      layers: [],
      ...configResponse,
      config: {
        model: "fixture",
        default_permissions: profileId,
        project_doc_max_bytes: 0,
        features: { hooks: false },
        notify: [],
        permissions: { [profileId]: profile() },
        shell_environment_policy: {
          inherit: "core",
          ignore_default_excludes: false,
          experimental_use_profile: false,
        },
        allow_login_shell: false,
        ...configResponse?.config,
      },
    },
    "experimentalFeature/list": {
      data: [{ name: "cli_daybreak", enabled: false }],
    },
    "account/read": { account: { type: "apiKey" } },
    "model/list": { data: [{ model: "fixture", availableAccessPrograms: {} }] },
    "thread/start": {
      thread: { id: threadId, ephemeral: true },
      approvalPolicy: "never",
      activePermissionProfile: {
        id: profileMode === "fallback" ? ":read-only" : profileId,
      },
      sandbox: {
        ...(solver
          ? {
              type: "workspaceWrite",
              networkAccess: false,
              writableRoots: [root],
              excludeTmpdirEnvVar: true,
              excludeSlashTmp: true,
            }
          : { type: "readOnly", networkAccess: false }),
        ...(sandboxResponse && JSON.parse(sandboxResponse)),
      },
      model: "fixture",
      modelProvider: "openai",
    },
    "command/exec": { exitCode: 0, stdout: "", stderr: "" },
    "turn/start": { turn: { id: turnId } },
  };
  assert.ok(Object.hasOwn(replies, method), "Unexpected request " + method);
  send({ id, result: replies[method] });
  if (method === "turn/start") {
    completed({ type: "agentMessage", text: JSON.stringify(answer(params)) });
    // Neither a different thread nor an earlier turn can replace the answer.
    for (const ids of [
      { threadId: "other-thread", turnId },
      { threadId, turnId: "other-turn" },
    ])
      send({
        method: "item/completed",
        params: { ...ids, item: { type: "agentMessage", text: "unrelated" } },
      });
    send({
      method: "turn/completed",
      params: { threadId, turn: { id: turnId, status: "completed" } },
    });
  }
}
