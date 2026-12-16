import { generatePatchProposal } from "../../mcp/patchflow/runtime.mjs";

const [repository, finding, ...extra] = process.argv.slice(2);
if (!repository || !finding || extra.length)
  throw new Error("Usage: node generate.mjs <git-root> <finding-file>");

const controller = new AbortController();
for (const signal of ["SIGINT", "SIGTERM"])
  process.once(signal, () => controller.abort(signal));

try {
  const proposal = await generatePatchProposal(
    repository,
    finding,
    controller.signal,
  );
  process.stdout.write(JSON.stringify(proposal) + "\n");
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = controller.signal.aborted ? 130 : 1;
}
