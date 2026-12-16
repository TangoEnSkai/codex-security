import { mkdir, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { buildBundledPlugin } from "./build-plugin.mjs";

// The local marketplace uses exactly the payload shipped with the CLI.
const marketplace = resolve(
  import.meta.dirname,
  "../../../.internal/patchflow",
);
await buildBundledPlugin({
  destination: join(marketplace, "plugins/codex-security"),
});
const metadata = join(marketplace, ".agents/plugins");
await mkdir(metadata, { recursive: true });
await writeFile(
  join(metadata, "marketplace.json"),
  JSON.stringify({
    name: "patchflow-preview",
    interface: { displayName: "PatchFlow Preview" },
    plugins: [
      {
        name: "codex-security",
        source: { source: "local", path: "./plugins/codex-security" },
        policy: { installation: "AVAILABLE", authentication: "ON_INSTALL" },
        category: "Security",
      },
    ],
  }) + "\n",
);
console.log("Generated local PatchFlow marketplace at " + marketplace);
