import { realpath } from "node:fs/promises";
import nodeModule from "node:module";
import {
  basename,
  dirname,
  isAbsolute,
  join,
  relative,
  resolve,
} from "node:path";
import { isDeepStrictEqual } from "node:util";
import { profileConfigOverrides } from "../../../scripts/codex_profile.mjs";
import {
  comparableProfile,
  withPreflightClient,
} from "../deep-scan/permission-profile-preflight.js";
import {
  appServerCyberAccessProgram,
  MODEL_FILE_SETTINGS,
  trustedPatchCatalog,
  trustedPatchOrigin,
} from "../cli-daybreak.js";
import { isWithin } from "../trusted-executable.js";
import { asRecord } from "../record.js";
import { roleWorkspaceRoot, type RunPatchTurn } from "./turn.js";

const profileId = "codex_security_patchflow";

// On Linux the sandbox re-executes the native binary, which can be separate
// from the npm launcher. Grant access to the executable, never its parent.
async function sandboxExecutable(codexPath: string) {
  const path = await realpath(codexPath);
  if (process.platform !== "linux" || basename(path) !== "codex.js")
    return path;
  const arch = process.arch === "arm64" ? "aarch64" : "x86_64";
  let root;
  try {
    root = dirname(
      nodeModule
        .createRequire(path)
        .resolve(`@openai/codex-linux-${process.arch}/package.json`),
    );
  } catch {
    root = dirname(dirname(path));
  }
  return realpath(
    join(root, "vendor", arch + "-unknown-linux-musl", "bin", "codex"),
  );
}

// A provider command runs on the host. Keep its working directory and
// path tied to the user's configuration when the thread switches checkout.
async function providerAuth(
  settings: Record<string, unknown>,
  home: string,
  repository: string,
  workspace: string,
) {
  const id = String(settings.model_provider ?? "openai");
  const provider = asRecord(asRecord(settings.model_providers)?.[id]);
  const auth = asRecord(provider?.auth);
  if (!auth) return {};
  if (
    id.includes(".") ||
    typeof auth.command !== "string" ||
    (auth.cwd != null && typeof auth.cwd !== "string")
  )
    throw new Error("Cannot pin the PatchFlow provider command.");
  async function trusted(path: string) {
    const absolute = await realpath(path);
    if (isWithin(repository, absolute) || isWithin(workspace, absolute))
      throw new Error("Provider authentication must run outside the checkout.");
    return absolute;
  }
  const cwd = await trusted(resolve(home, auth.cwd ?? "."));
  const prefix = "model_providers." + id + ".auth.";
  return {
    [prefix + "cwd"]: cwd,
    ...(/[\\/]/u.test(auth.command) && {
      [prefix + "command"]: await trusted(resolve(cwd, auth.command)),
    }),
  };
}

// Hooks execute in the host app server, outside the role's permission profile.
// config/read reports origins per command, including a separate Windows override.
function trustedHooks(
  hooks: unknown,
  origins: Record<string, unknown> | undefined,
) {
  if (hooks == null) return true;
  const events = asRecord(hooks);
  if (!events) return false;
  for (const [event, groups] of Object.entries(events)) {
    if (!Array.isArray(groups)) return false;
    for (const [i, group] of groups.entries()) {
      const commands = asRecord(group)?.hooks;
      if (!Array.isArray(commands)) return false;
      for (const [j, entry] of commands.entries()) {
        const hook = asRecord(entry);
        const key = `hooks.${event}.${i}.hooks.${j}.command`;
        if (
          hook?.type !== "command" ||
          !trustedPatchOrigin(origins?.[key]) ||
          (hook.commandWindows != null &&
            !trustedPatchOrigin(origins?.[key + "_windows"]))
        )
          return false;
      }
    }
  }
  return true;
}

/** The installed plugin uses the caller's Codex executable and native profile. */
export function patchTurn(
  codexPath: string,
  env: Record<string, string>,
  home: string,
  repository: string,
): RunPatchTurn {
  return async ({ directory, signal, role, prompt, outputSchema, onEvent }) => {
    const solver = role === "solver";
    const apiKey = env["CODEX_API_KEY"];
    const root = roleWorkspaceRoot(role, directory);
    const profile = {
      filesystem: {
        ":minimal": "read",
        [await sandboxExecutable(codexPath)]: { ".": "read" },
        [process.execPath]: { ".": "read" },
        [root]: { ".": solver ? "write" : "read" },
      },
      network: { enabled: false },
    };
    // Even a previously trusted checkout cannot choose the sandbox or pass
    // the app server's credentials to repository commands.
    const project =
      process.platform === "win32"
        ? directory.replace(/[A-Z]/g, (letter) => letter.toLowerCase())
        : directory;
    const args = [
      "app-server",
      "--disable",
      "plugins",
      "--disable",
      "shell_snapshot",
      "--config",
      "project_root_markers=[]",
      // Codex loads project documents before the role sandbox can restrict links.
      "--config",
      "project_doc_max_bytes=0",
      "--config",
      `projects={${JSON.stringify(project)}={trust_level="untrusted"}}`,
      "--config",
      "allow_login_shell=false",
      "--config",
      'shell_environment_policy.inherit="core"',
      "--config",
      "shell_environment_policy.ignore_default_excludes=false",
      "--config",
      "shell_environment_policy.experimental_use_profile=false",
      ...profileConfigOverrides({
        default_permissions: profileId,
        [`permissions.${profileId}`]: profile,
      }).flatMap((setting) => ["--config", setting]),
    ];
    if (apiKey) args.push("--config", 'cli_auth_credentials_store="ephemeral"');
    return withPreflightClient(
      {
        context: "patchflow",
        codexPath,
        // Startup itself may request provider credentials before config/read.
        cwd: home,
        env,
        signal,
        configOverrides: [],
        appServerArgs: args,
      },
      async (client) => {
        const request = client.request.bind(client);
        const { config, origins } = await request("config/read", {
          cwd: directory,
          includeLayers: true,
        });
        const settings = asRecord(config);
        if (!settings)
          throw new Error("Codex did not return the effective configuration.");
        if (!trustedPatchCatalog(settings, origins))
          throw new Error(
            "Codex could not verify a trusted patch catalog route. Remove repository endpoint overrides and retry.",
          );
        // Codex reads these files on the host before the role sandbox applies.
        const sources = asRecord(origins);
        if (!trustedHooks(settings.hooks, sources))
          throw new Error("PatchFlow requires a trusted source for hooks.");
        // Notifications run on the host. Codex reports a source for each
        // argument, including the command itself at notify.0.
        const notify = settings.notify ?? [];
        if (
          !Array.isArray(notify) ||
          !notify.every(
            (arg, i) =>
              typeof arg === "string" &&
              trustedPatchOrigin(sources?.[`notify.${i}`]),
          )
        )
          throw new Error("PatchFlow requires a trusted source for notify.");
        for (const key of MODEL_FILE_SETTINGS) {
          if (settings[key] != null && !trustedPatchOrigin(sources?.[key]))
            throw new Error(`PatchFlow requires a trusted source for ${key}.`);
        }
        const auth = await providerAuth(settings, home, repository, root);
        const shell = asRecord(settings.shell_environment_policy);
        const configured = asRecord(
          asRecord(settings.permissions)?.[profileId],
        );
        if (
          settings.default_permissions !== profileId ||
          settings.project_doc_max_bytes !== 0 ||
          !configured ||
          !isDeepStrictEqual(comparableProfile(configured), profile) ||
          shell?.inherit !== "core" ||
          shell.ignore_default_excludes !== false ||
          shell.experimental_use_profile !== false ||
          settings.allow_login_shell !== false
        )
          throw new Error(
            "Codex did not isolate the PatchFlow sandbox environment.",
          );
        if (apiKey && (settings.model_provider ?? "openai") === "openai")
          await request("account/login/start", { type: "apiKey", apiKey });
        // A repository cannot add integrations or request approvals for a repair.
        const servers = Object.keys(asRecord(settings.mcp_servers) ?? {});
        const started = await request("thread/start", {
          cwd: directory,
          threadSource: solver ? "security_remediation" : "security_validation",
          ephemeral: true,
          approvalPolicy: "never",
          permissions: profileId,
          config: {
            ...auth,
            // Pin the checked command even if the project changes at startup.
            notify,
            ...(servers.length && {
              mcp_servers: Object.fromEntries(
                servers.map((name) => [name, { enabled: false }]),
              ),
            }),
          },
        });
        const thread = asRecord(started.thread);
        const threadId = thread?.id;
        if (
          typeof threadId !== "string" ||
          !thread?.ephemeral ||
          typeof started.model !== "string" ||
          typeof started.modelProvider !== "string"
        )
          throw new Error("Codex did not start an ephemeral PatchFlow thread.");
        const sandbox = asRecord(started.sandbox);
        const roots = sandbox?.writableRoots;
        if (
          asRecord(started.activePermissionProfile)?.id !== profileId ||
          started.approvalPolicy !== "never" ||
          sandbox?.type !== (solver ? "workspaceWrite" : "readOnly") ||
          sandbox.networkAccess !== false ||
          (solver &&
            (sandbox.excludeSlashTmp !== true ||
              sandbox.excludeTmpdirEnvVar !== true ||
              !Array.isArray(roots) ||
              roots.length !== 1 ||
              typeof roots[0] !== "string" ||
              !isAbsolute(roots[0]) ||
              relative(root, roots[0]) !== ""))
        )
          throw new Error(
            "Codex did not select the requested PatchFlow sandbox.",
          );
        const preflight = await request("command/exec", {
          command: [process.execPath, "-e", ""],
          cwd: directory,
          permissionProfile: profileId,
        });
        if (preflight.exitCode !== 0)
          throw new Error(
            String(
              preflight.stderr ||
                preflight.stdout ||
                "Codex sandbox check failed.",
            ),
          );
        const cyberAccessProgram = await appServerCyberAccessProgram(
          settings,
          started.model,
          started.modelProvider,
          threadId,
          request,
        );
        let answer: string | undefined;
        for await (const event of client.turnEvents({
          threadId,
          permissions: profileId,
          cyberAccessProgram,
          outputSchema,
          input: [{ type: "text", text: prompt, text_elements: [] }],
        })) {
          onEvent(event);
          const params = asRecord(event.params);
          const item = asRecord(params?.item);
          if (
            event.method === "item/completed" &&
            item?.type === "agentMessage" &&
            typeof item.text === "string"
          )
            answer = item.text;
          if (event.method === "turn/completed") {
            const turn = asRecord(params?.turn);
            if (turn?.status !== "completed")
              throw new Error(
                String(
                  asRecord(turn?.error)?.message ??
                    "PatchFlow turn did not complete.",
                ),
              );
          }
        }
        if (!answer) throw new Error("Codex returned no PatchFlow answer.");
        return answer;
      },
    );
  };
}
