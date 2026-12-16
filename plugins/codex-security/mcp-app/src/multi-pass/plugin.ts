import { lstat, mkdtemp, open, readdir, realpath, rm } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, join, relative, resolve } from "node:path";
import { isExecutableFile } from "../executable-path.js";
import { isWithin, resolveTrustedExecutable } from "../trusted-executable.js";
import { patchTurn } from "./app-server.js";
import { definedEnvironment } from "./environment.js";
import {
  STANDALONE_REMEDIATION_EVIDENCE,
  standaloneRemediationText,
} from "./finding.js";
import { nullIfMissingFile } from "./host.js";
import { sha256Text } from "../contract-values.js";
import { runController } from "./controller.js";
import { createBackend } from "./workers.js";
import { localGit } from "./workspace.js";

async function readFinding(path: string, repository: string, target: string) {
  const file = resolve(path);
  const selected = await lstat(file, { bigint: true });
  if (!selected.isFile()) throw new Error("Input files must be regular files.");
  const canonical = await realpath(file);
  if (
    (isWithin(repository, file) || isWithin(resolve(target), file)) &&
    !isWithin(repository, canonical)
  )
    throw new Error("A finding path in the checkout cannot link outside it.");
  const handle = await open(canonical, "r");
  try {
    const opened = await handle.stat({ bigint: true });
    // On Windows, lstat and fstat can report different volume serial widths.
    // Check the open handle's file ID and recheck the full path identity.
    const current =
      process.platform === "win32"
        ? await lstat(canonical, { bigint: true })
        : opened;
    if (
      !opened.isFile() ||
      selected.ino !== opened.ino ||
      selected.dev !== current.dev ||
      selected.ino !== current.ino
    )
      throw new Error("The selected finding changed while opening it.");
    const finding = await handle.readFile("utf8");
    if (!finding.trim()) throw new Error("The finding is empty.");
    return (
      STANDALONE_REMEDIATION_EVIDENCE +
      "\n\n" +
      standaloneRemediationText(finding)
    );
  } finally {
    await handle.close();
  }
}

// Resolve existing parents even when Codex has not created its home yet.
async function canonicalPath(path: string): Promise<string> {
  const existing = await realpath(path).catch(nullIfMissingFile);
  if (!existing && dirname(path) === path)
    throw new Error("Codex home is unavailable.");
  return existing ?? join(await canonicalPath(dirname(path)), basename(path));
}

/** Pin the selected Git root and keep all role workspaces outside it. */
export async function generatePatchProposal(
  target: string,
  findingFile: string,
  signal: AbortSignal,
) {
  signal.throwIfAborted();
  const repository = await realpath(target);
  const metadata = await lstat(join(repository, ".git")).catch(
    nullIfMissingFile,
  );
  if (!metadata?.isFile() && !metadata?.isDirectory())
    throw new Error("Select the root of a Git working tree.");
  const finding = await readFinding(findingFile, repository, target);
  let protectedRoot = repository;
  for (
    let dir = dirname(repository);
    dir !== dirname(dir);
    dir = dirname(dir)
  ) {
    // Sandboxes can mount an empty .git to protect a writable root.
    const gitPath = join(dir, ".git");
    const entry = await lstat(gitPath).catch(nullIfMissingFile);
    if (entry && (!entry.isDirectory() || (await readdir(gitPath)).length))
      protectedRoot = dir;
  }
  const environment = definedEnvironment(process.env);
  for (const name of Object.keys(environment))
    if (name.toUpperCase().startsWith("GIT_")) delete environment[name];
  const git = await resolveTrustedExecutable("git", environment, protectedRoot);
  if (!git) throw new Error("Git is unavailable on a trusted path.");
  const source = {
    git: git.executable,
    environment: git.environment,
    repository,
    signal,
  };
  const inspect = localGit(source, repository);
  const rootPath = (await inspect("rev-parse", "--show-toplevel")).replace(
    /\r?\n$/u,
    "",
  );
  if (relative(repository, await realpath(rootPath)) !== "")
    throw new Error("Select the root of a Git working tree.");
  const commit = (
    await inspect("rev-parse", "--verify", "HEAD^{commit}")
  ).trim();
  // A .git file can redirect rev-parse to another repository while still
  // reporting this directory as its top level. Check the registered worktree.
  if (
    metadata.isFile() ||
    (await lstat(join(repository, ".git", "commondir")).catch(
      nullIfMissingFile,
    ))
  ) {
    const worktrees = await inspect("worktree", "list", "--porcelain", "-z");
    const registered = worktrees.split("\0\0").some((entry) => {
      const [path, head] = entry.split("\0");
      return (
        path.startsWith("worktree ") &&
        relative(repository, path.slice("worktree ".length)) === "" &&
        head === "HEAD " + commit
      );
    });
    if (!registered)
      throw new Error("Git metadata is not bound to the selected checkout.");
  }

  const configured = environment["CODEX_CLI_PATH"];
  const codex =
    configured && configured !== "codex"
      ? { executable: resolve(configured), environment: git.environment }
      : await resolveTrustedExecutable("codex", git.environment, protectedRoot);
  if (
    !codex ||
    !isExecutableFile(codex.executable) ||
    isWithin(protectedRoot, await realpath(codex.executable))
  )
    throw new Error("Codex is unavailable on a trusted path.");
  const home = await canonicalPath(
    resolve(environment["CODEX_HOME"] || join(homedir(), ".codex")),
  );
  const temporary = await realpath(tmpdir());
  if (isWithin(protectedRoot, home) || isWithin(protectedRoot, temporary))
    throw new Error(
      "Codex home and temporary workspaces must be outside the source checkout.",
    );
  const env = definedEnvironment(codex.environment);
  if (env["CODEX_HOME"]) env["CODEX_HOME"] = home;
  const root = await mkdtemp(join(temporary, "patchflow-"));
  try {
    const workspace = {
      ...source,
      root,
      commit,
      privateGitObjects: true,
    };
    const run = patchTurn(codex.executable, env);
    const outcome = await runController(
      {
        checkpoint: {},
        fingerprint: sha256Text(JSON.stringify({ commit, finding })),
        candidates: 2,
        maxRounds: 1,
        signal,
        onProgress: (event) =>
          process.stderr.write(JSON.stringify(event) + "\n"),
      },
      createBackend(workspace, finding, run),
    );
    return { commit, ...outcome };
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}
