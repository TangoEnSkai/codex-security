# Propose a patch with PatchFlow

Ask Codex to `Use $codex-security:patchflow on /path/to/repo for /path/to/finding.md`.
The skill compares two patches against the parent repository’s committed `HEAD`.
It copies local submodule contents for context and leaves your working tree and index unchanged.

Each patch gets three independent reviews. A judge selects the best patch scoring
at least 7/10. The skill returns the diff for review or reports that neither
patch qualified. For multiple rounds, resumable checkpoints and patch application,
use the [multi-pass CLI](multi-pass.md).

You need Git, [a supported Node.js version](../README.md#quick-start) and an
authenticated Codex installation that can launch nested sandboxes. The skill
runs locally and works without `cs`. A typical run uses nine model turns.
Configure custom model providers and endpoints in your user settings.
PatchFlow rejects repository overrides to the selected provider before signing
in or starting a thread.
PatchFlow runs repository commands without network access and limits shell
environment inheritance to Codex's core variables. Each role gets a separate
workspace with local Git objects for the selected commit. The
`codex_security_patchflow` permission profile limits file access to that
workspace, the executables and Codex's minimal runtime files. PatchFlow stops
if the installed sandbox cannot enforce this profile.

## Build the local marketplace

With pnpm installed, run these commands from the repository root.

```sh
pnpm --dir sdk/typescript install --frozen-lockfile
pnpm --dir plugins/codex-security/mcp-app install --frozen-lockfile
pnpm --dir sdk/typescript run build:plugin:patchflow
```

The [marketplace script](../sdk/typescript/scripts/build-patchflow-plugin.mjs) puts the normal plugin build under `.internal/patchflow` with a local marketplace manifest.

## Try it offline

This POSIX demo uses a disposable repository and a [synthetic app-server](../scripts/fixtures/patchflow-app-server.mjs). It exercises the bundled helper, app-server protocol, Git workspaces, reviews, judge evidence checks and scoring without model calls. Use a temporary directory outside Git checkouts with trusted owner permissions.

```sh
demo=$(mktemp -d)
git init -q "$demo/repo"
printf '%s\n' 'def can_read(actor, document):' '    return actor["id"] == document["owner_id"]' > "$demo/repo/access.py"
printf '%s\n' 'Require both owner and tenant equality in can_read.' > "$demo/repo/finding.md"
git -C "$demo/repo" add access.py finding.md
git -C "$demo/repo" -c user.name=Fixture -c user.email=fixture@example.invalid commit -qm fixture
node scripts/demo-plugin-patchflow.mjs "$demo/repo" "$demo/proposal.patch"
git -C "$demo/repo" apply --check "$demo/proposal.patch"
node scripts/demo-plugin-patchflow.mjs "$demo/repo" "$demo/rejected.patch" --no-winner
test ! -e "$demo/rejected.patch"
git -C "$demo/repo" status --porcelain
```

Each run checks for nine distinct processes. The accepted run writes a new patch with score 9. The rejected run reports `winner: null` and writes nothing. The demo removes its own state after each run.

## Use the plugin with Codex

With a compatible Codex installation and account, add this local marketplace in a test profile. This build uses the same plugin name as the standard installation.

```sh
codex plugin marketplace add ./.internal/patchflow
codex plugin add codex-security@patchflow-preview
```

In that profile, ask Codex to `Use $codex-security:patchflow on /path/to/repo for /path/to/finding.md`. To run the same helper directly with live workers, use the following command.

```sh
node .internal/patchflow/plugins/codex-security/skills/patchflow/generate.mjs /path/to/repo /path/to/finding.md
```

The [helper](../plugins/codex-security/mcp-app/src/multi-pass/plugin.ts)
uses Codex from a trusted `PATH` or `CODEX_CLI_PATH`. It needs temporary space
outside the checkout and discards its workspaces on exit.

Progress goes to stderr and the JSON result goes to stdout. For `accepted`,
inspect `commit`, `candidate.output.patch`, `candidate.report`, `rating` and
`justification`. A `failed` result has no patch. Execution errors exit nonzero.
