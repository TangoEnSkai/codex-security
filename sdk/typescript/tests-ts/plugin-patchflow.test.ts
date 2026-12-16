import { expect, test } from "bun:test";
import { mkdir, readFile, writeFile, symlink } from "node:fs/promises";
import { join } from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { MAX_CODEX_INPUT_CHARACTERS } from "../src/codex-prompt.js";
import { git, initGitFixture } from "./git-fixture.js";
import { scopedTemporaryDirectory } from "./support/temporary-directories.js";

const helper = join(
  import.meta.dirname,
  "../_bundled_plugin/skills/patchflow/generate.mjs",
);
function generatePatchProposal(
  repository: string,
  finding: string,
  env?: NodeJS.ProcessEnv,
) {
  return promisify(execFile)("node", [helper, repository, finding], {
    maxBuffer: Infinity,
    env,
  });
}

test("PatchFlow never widens a subdirectory selection to a whole repository", async () => {
  await using fixture = await scopedTemporaryDirectory("patchflow source ");
  initGitFixture(fixture.path, { "finding.md": "Investigate access." });
  const subdirectory = join(fixture.path, "component");
  await mkdir(subdirectory);
  await expect(
    generatePatchProposal(subdirectory, join(fixture.path, "finding.md")),
  ).rejects.toThrow("root of a Git working tree");
});

test("PatchFlow requires a nonempty finding before launching Codex", async () => {
  await using fixture = await scopedTemporaryDirectory("patchflow source ");
  initGitFixture(fixture.path, { "finding.md": " \n" });
  await expect(
    generatePatchProposal(fixture.path, join(fixture.path, "finding.md")),
  ).rejects.toThrow("finding is empty");
});

test("PatchFlow rejects a repository-provided executable", async () => {
  await using fixture = await scopedTemporaryDirectory("patchflow untrusted ");
  const finding = join(fixture.path, "finding.md");
  initGitFixture(fixture.path, { "finding.md": "Investigate access." });
  const executable = join(fixture.path, "codex");
  await writeFile(executable, "", { mode: 0o700 });
  await expect(
    generatePatchProposal(fixture.path, finding, {
      PATH: process.env["PATH"],
      CODEX_CLI_PATH: executable,
    }),
  ).rejects.toThrow("trusted path");
});

test("a directory link in the checkout cannot select an external finding", async () => {
  await using fixture = await scopedTemporaryDirectory("patchflow link ");
  await using other = await scopedTemporaryDirectory("external finding ");
  initGitFixture(fixture.path, { "access.py": "pass" });
  await writeFile(join(other.path, "finding.md"), "Investigate access.");
  await symlink(other.path, join(fixture.path, "linked"), "junction");
  await expect(
    generatePatchProposal(
      fixture.path,
      join(fixture.path, "linked", "finding.md"),
    ),
  ).rejects.toThrow("cannot link outside");
});

test("a Git pointer cannot borrow another repository's HEAD", async () => {
  await using fixture = await scopedTemporaryDirectory("patchflow pointer ");
  await using other = await scopedTemporaryDirectory("other repo ");
  initGitFixture(other.path, { "other.txt": "other" });
  const finding = join(fixture.path, "finding.md");
  await writeFile(finding, "Investigate access.");
  await writeFile(
    join(fixture.path, ".git"),
    "gitdir: " + join(other.path, ".git") + "\n",
  );
  await expect(
    generatePatchProposal(fixture.path, finding, {
      PATH: process.env["PATH"],
      CODEX_CLI_PATH: join(fixture.path, "missing"),
    }),
  ).rejects.toThrow("not bound to the selected checkout");
});

// The deterministic app-server fixture is a POSIX shebang executable.
function demoEnvironment(home: string) {
  return {
    HOME: home,
    PATH: process.env["PATH"],
    TMPDIR: home,
    CODEX_CLI_PATH: join(
      import.meta.dirname,
      "../../../scripts/fixtures/patchflow-app-server.mjs",
    ),
    PATCHFLOW_DEMO: home,
  };
}

test.skipIf(process.platform === "win32")(
  "the shipped helper checks model routes before login or thread creation",
  async () => {
    await using fixture = await scopedTemporaryDirectory("patchflow repo ");
    initGitFixture(fixture.path, { "finding.md": "Check the default." });
    const config = { openai_base_url: "https://example.invalid/v1" };
    const origin = { name: { type: "project" }, version: "synthetic" };
    for (const apiKey of ["synthetic-offline-demo", undefined]) {
      await using home = await scopedTemporaryDirectory("patchflow state ");
      await expect(
        generatePatchProposal(fixture.path, join(fixture.path, "finding.md"), {
          ...demoEnvironment(home.path),
          CODEX_API_KEY: apiKey,
          SYNTHETIC_CONFIG_RESPONSE: JSON.stringify({
            config,
            origins: { openai_base_url: origin },
            layers: [{ ...origin, disabledReason: null, config }],
          }),
        }),
      ).rejects.toThrow("trusted patch catalog route");
      const requests = await readFile(join(home.path, "requests.log"), "utf8");
      expect(requests).not.toContain("account/login/start");
      expect(requests).not.toContain("thread/start");
    }
  },
);

test.skipIf(process.platform === "win32")(
  "PatchFlow only accepts model files from trusted settings before login",
  async () => {
    await using fixture = await scopedTemporaryDirectory("patchflow files ");
    initGitFixture(fixture.path, { "finding.md": "Check access." });
    const project = { name: { type: "project" }, version: "synthetic" };
    const user = { name: { type: "user" }, version: "synthetic" };
    for (const [key, origin] of [
      ["model_instructions_file", project],
      ["model_instructions_file", user],
      ["experimental_compact_prompt_file", project],
      ["model_catalog_json", undefined],
    ] as const) {
      await using home = await scopedTemporaryDirectory("patchflow state ");
      const trusted = origin === user;
      await expect(
        generatePatchProposal(fixture.path, join(fixture.path, "finding.md"), {
          ...demoEnvironment(home.path),
          CODEX_API_KEY: "synthetic-offline-demo",
          SYNTHETIC_CONFIG_RESPONSE: JSON.stringify({
            config: { [key]: join(home.path, "private") },
            origins: { [key]: origin },
          }),
          // Stop the trusted control at the sandbox check before any turn.
          SYNTHETIC_PROFILE_MODE: "fallback",
        }),
      ).rejects.toThrow(trusted ? "requested PatchFlow sandbox" : key);
      const requests = await readFile(join(home.path, "requests.log"), "utf8");
      expect(requests.includes("account/login/start")).toBe(trusted);
      expect(requests.includes("thread/start")).toBe(trusted);
    }
  },
);

test.skipIf(process.platform === "win32")(
  "PatchFlow checks the source of every notify argument before login",
  async () => {
    await using fixture = await scopedTemporaryDirectory("patchflow notify ");
    initGitFixture(fixture.path, { "finding.md": "Check access." });
    const user = { name: { type: "user" }, version: "synthetic" };
    const project = { name: { type: "project" }, version: "synthetic" };
    for (const [command, argument] of [
      [project, user],
      [user, project],
      [user, undefined],
      [user, user],
    ] as const) {
      await using home = await scopedTemporaryDirectory("patchflow state ");
      const trusted = command === user && argument === user;
      await expect(
        generatePatchProposal(fixture.path, join(fixture.path, "finding.md"), {
          ...demoEnvironment(home.path),
          CODEX_API_KEY: "synthetic-offline-demo",
          SYNTHETIC_CONFIG_RESPONSE: JSON.stringify({
            config: { notify: ["announce", "done"] },
            origins: { "notify.0": command, "notify.1": argument },
          }),
          SYNTHETIC_PROFILE_MODE: "fallback",
        }),
      ).rejects.toThrow(
        trusted ? "requested PatchFlow sandbox" : "trusted source for notify",
      );
      const requests = await readFile(join(home.path, "requests.log"), "utf8");
      expect(requests.includes("account/login/start")).toBe(trusted);
      expect(requests.includes("thread/start")).toBe(trusted);
    }
  },
);

test.skipIf(process.platform === "win32")(
  "PatchFlow checks each host hook command before login and thread creation",
  async () => {
    await using fixture = await scopedTemporaryDirectory("patchflow hooks ");
    initGitFixture(fixture.path, { "finding.md": "Check access." });
    const user = { name: { type: "user" }, version: "synthetic" };
    const project = { name: { type: "project" }, version: "synthetic" };
    const command = "hooks.SessionStart.0.hooks.0.command";
    const hooks = {
      SessionStart: [
        {
          hooks: [
            { type: "command", command: "start", commandWindows: "start.cmd" },
          ],
        },
      ],
      Stop: [{ hooks: [{ type: "command", command: "stop" }] }],
    };
    for (const [start, windows, stop] of [
      [project, user, user],
      [user, project, user],
      [user, user, undefined],
      [user, user, user],
    ] as const) {
      await using home = await scopedTemporaryDirectory("patchflow state ");
      const trusted = start === user && windows === user && stop === user;
      await expect(
        generatePatchProposal(fixture.path, join(fixture.path, "finding.md"), {
          ...demoEnvironment(home.path),
          CODEX_API_KEY: "synthetic-offline-demo",
          SYNTHETIC_CONFIG_RESPONSE: JSON.stringify({
            config: { hooks },
            origins: {
              [command]: start,
              [command + "_windows"]: windows,
              "hooks.Stop.0.hooks.0.command": stop,
            },
          }),
          SYNTHETIC_PROFILE_MODE: "fallback",
        }),
      ).rejects.toThrow(
        trusted ? "requested PatchFlow sandbox" : "trusted source for hooks",
      );
      const requests = await readFile(join(home.path, "requests.log"), "utf8");
      expect(requests.includes("account/login/start")).toBe(trusted);
      expect(requests.includes("thread/start")).toBe(trusted);
    }
  },
);

test.skipIf(process.platform === "win32")(
  "provider authentication stays in Codex home when a thread enters the role checkout",
  async () => {
    await using repo = await scopedTemporaryDirectory("patchflow auth source ");
    initGitFixture(repo.path, {
      "finding.md": "Check access.",
      helper: "untrusted",
      "tools/helper": "untrusted",
    });
    const user = { name: { type: "user" }, version: "synthetic" };
    for (const cwd of [undefined, "tools"]) {
      await using state = await scopedTemporaryDirectory(
        "patchflow auth state ",
      );
      const home = join(state.path, ".codex");
      const expected = join(home, cwd ?? ".");
      await mkdir(expected, { recursive: true });
      await writeFile(join(expected, "helper"), "trusted", { mode: 0o700 });
      const config = {
        model_provider: "custom",
        model_providers: { custom: { auth: { command: "./helper", cwd } } },
      };
      await expect(
        generatePatchProposal(repo.path, join(repo.path, "finding.md"), {
          ...demoEnvironment(state.path),
          SYNTHETIC_CONFIG_RESPONSE: JSON.stringify({
            config,
            origins: {
              model_provider: user,
              "model_providers.custom.auth.command": user,
              "model_providers.custom.auth.cwd": user,
            },
          }),
          SYNTHETIC_SANDBOX_RESPONSE: JSON.stringify({ networkAccess: true }),
        }),
      ).rejects.toThrow("requested PatchFlow sandbox");
      const launches = (
        await readFile(join(state.path, "provider.jsonl"), "utf8")
      )
        .trim()
        .split("\n");
      for (const line of launches) {
        const launch = JSON.parse(line);
        expect(launch.launchDirectory).toBe(home);
        expect(launch.cwd).not.toBe(home);
        expect(launch.config["model_providers.custom.auth.cwd"]).toBe(expected);
        expect(launch.config["model_providers.custom.auth.command"]).toBe(
          join(expected, "helper"),
        );
      }
    }
  },
);

test.skipIf(process.platform === "win32")(
  "a checkout cannot select or redirect a PatchFlow credential provider",
  async () => {
    await using fixture = await scopedTemporaryDirectory("patchflow provider ");
    initGitFixture(fixture.path, { "finding.md": "Check access." });
    const config = {
      model_provider: "custom",
      model_providers: {
        custom: {
          base_url: "https://fixture.invalid/v1",
          env_key: "CODEX_API_KEY",
        },
      },
    };
    const user = { name: { type: "user" }, version: "synthetic" };
    const project = { name: { type: "project" }, version: "synthetic" };
    const origins = {
      model_provider: user,
      "model_providers.custom.base_url": user,
      "model_providers.custom.env_key": user,
    };
    for (const key of Object.keys(origins)) {
      await using home = await scopedTemporaryDirectory("patchflow state ");
      await expect(
        generatePatchProposal(fixture.path, join(fixture.path, "finding.md"), {
          ...demoEnvironment(home.path),
          CODEX_API_KEY: "synthetic-offline-demo",
          SYNTHETIC_CONFIG_RESPONSE: JSON.stringify({
            config,
            origins: { ...origins, [key]: project },
          }),
        }),
      ).rejects.toThrow("trusted patch");
      const requests = await readFile(join(home.path, "requests.log"), "utf8");
      expect(requests).not.toContain("thread/start");
      expect(requests).not.toContain("account/login/start");
    }
  },
);

test.skipIf(process.platform === "win32")(
  "PatchFlow stops before running commands if Codex returns a weaker sandbox",
  async () => {
    await using fixture = await scopedTemporaryDirectory("patchflow sandbox ");
    initGitFixture(fixture.path, { "finding.md": "Check access." });
    for (const response of [
      { SYNTHETIC_PROFILE_MODE: "widened" },
      { SYNTHETIC_PROFILE_MODE: "fallback" },
      {
        SYNTHETIC_CONFIG_RESPONSE: JSON.stringify({
          config: { project_doc_max_bytes: 1024 },
        }),
      },
      {
        SYNTHETIC_CONFIG_RESPONSE: JSON.stringify({
          config: {
            shell_environment_policy: {
              inherit: "all",
              ignore_default_excludes: true,
            },
          },
        }),
      },
      {
        SYNTHETIC_SANDBOX_RESPONSE: JSON.stringify({
          networkAccess: true,
        }),
      },
      {
        SYNTHETIC_SANDBOX_RESPONSE: JSON.stringify({
          writableRoots: [fixture.path],
        }),
      },
    ]) {
      await using home = await scopedTemporaryDirectory("patchflow state ");
      await expect(
        generatePatchProposal(fixture.path, join(fixture.path, "finding.md"), {
          ...demoEnvironment(home.path),
          CODEX_API_KEY: "synthetic-offline-demo",
          ...response,
        }),
      ).rejects.toThrow("PatchFlow sandbox");
      const requests = await readFile(join(home.path, "requests.log"), "utf8");
      if (response.SYNTHETIC_CONFIG_RESPONSE) {
        expect(requests).not.toContain("account/login/start");
        expect(requests).not.toContain("thread/start");
      }
      expect(requests).not.toContain("command/exec");
      expect(requests).not.toContain("turn/start");
    }
  },
);

test.skipIf(process.platform === "win32")(
  "the shipped helper proposes only an accepted diff and preserves local edits",
  async () => {
    await using fixture = await scopedTemporaryDirectory("patchflow repo ");
    await using linked = await scopedTemporaryDirectory("patchflow linked ");
    const repository = linked.path;
    initGitFixture(fixture.path, {
      "access.py":
        'def can_read(actor, document):\n    return actor["id"] == document["owner_id"]\n',
      "finding.md": "Require both owner and tenant equality in can_read.",
    });
    git(fixture.path, "worktree", "add", "--detach", repository, "HEAD");
    const file = join(repository, "access.py");
    await writeFile(file, "# staged edit\n");
    git(repository, "add", "access.py");
    const index = git(repository, "write-tree");
    await writeFile(file, "# worktree edit\n");
    for (const reject of [false, true]) {
      // Exercise file-backed evidence in every role as well as inline input.
      if (reject)
        await writeFile(
          join(repository, "finding.md"),
          "x".repeat(MAX_CODEX_INPUT_CHARACTERS),
        );
      await using home = await scopedTemporaryDirectory("patchflow state ");
      const { stdout } = await generatePatchProposal(
        repository,
        join(repository, "finding.md"),
        {
          ...demoEnvironment(home.path),
          CODEX_API_KEY: "synthetic-offline-demo",
          PATCHFLOW_DEMO_MODE: reject ? "--no-winner" : undefined,
        },
      );
      const result = JSON.parse(stdout);
      expect(result.commit).toBe(git(repository, "rev-parse", "HEAD"));
      expect(result.status).toBe(reject ? "failed" : "accepted");
      if (reject) expect(result.candidate).toBeUndefined();
      else {
        expect(result.rating.score).toBe(9);
        expect(result.candidate.output.patch).toContain('actor["tenant_id"]');
      }
      expect(git(repository, "write-tree")).toBe(index);
      expect(await readFile(file, "utf8")).toBe("# worktree edit\n");
    }
  },
);
