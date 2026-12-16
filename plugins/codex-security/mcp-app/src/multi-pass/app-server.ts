import { dirname } from "node:path";
import { withPreflightClient } from "../deep-scan/permission-profile-preflight.js";
import {
  appServerCyberAccessProgram,
  trustedPatchCatalog,
} from "../cli-daybreak.js";
import { asRecord } from "../record.js";
import type { RunPatchTurn } from "./turn.js";

/** The installed plugin uses the caller's Codex executable and native profile. */
export function patchTurn(
  codexPath: string,
  env: Record<string, string>,
): RunPatchTurn {
  return async ({ directory, signal, role, prompt, outputSchema, onEvent }) => {
    const solver = role === "solver";
    const apiKey = env["CODEX_API_KEY"];
    const args = ["app-server", "--disable", "plugins"];
    if (apiKey) args.push("--config", 'cli_auth_credentials_store="ephemeral"');
    if (solver) {
      // Include the solver's sibling PR description, never the source checkout.
      args.push(
        "--config",
        "sandbox_workspace_write.writable_roots=" +
          JSON.stringify([dirname(directory)]),
        "--config",
        "sandbox_workspace_write.exclude_tmpdir_env_var=true",
        "--config",
        "sandbox_workspace_write.exclude_slash_tmp=true",
      );
    }
    return withPreflightClient(
      {
        context: "patchflow",
        codexPath,
        cwd: directory,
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
        if (apiKey && (settings.model_provider ?? "openai") === "openai")
          await request("account/login/start", { type: "apiKey", apiKey });
        // A repository cannot add integrations or request approvals for a repair.
        const servers = Object.keys(asRecord(settings.mcp_servers) ?? {});
        const started = await request("thread/start", {
          threadSource: solver ? "security_remediation" : "security_validation",
          ephemeral: true,
          approvalPolicy: "never",
          sandbox: solver ? "workspace-write" : "read-only",
          ...(servers.length && {
            config: {
              mcp_servers: Object.fromEntries(
                servers.map((name) => [name, { enabled: false }]),
              ),
            },
          }),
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
        if (sandbox?.type !== (solver ? "workspaceWrite" : "readOnly"))
          throw new Error(
            "Codex did not select the requested PatchFlow sandbox.",
          );
        const preflight = await request("command/exec", {
          command: [process.execPath, "-e", ""],
          cwd: directory,
          sandboxPolicy: sandbox,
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
