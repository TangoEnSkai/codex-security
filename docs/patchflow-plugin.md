# Propose a patch with PatchFlow

Ask Codex to `Use $codex-security:patchflow on /path/to/repo for /path/to/finding.md`.

PatchFlow compares two patches against committed `HEAD`, using local
submodules for context. Three reviewers assess each patch. A judge returns
the best diff scoring at least **7/10**, or reports that neither qualified.
Your checkout and index stay unchanged. Use the [multi-pass CLI](multi-pass.md)
to run more rounds, resume or apply a patch.

## Run locally

Install Git and a [supported Node.js version](../README.md#quick-start).
Live runs also need an authenticated Codex with nested sandboxes and use
about nine model turns. Configure providers in user settings. PatchFlow
rejects repository overrides before login.

Each role runs in a separate workspace with hooks and notifications disabled.
Commands run offline and inherit only core environment variables.
PatchFlow stops if Codex cannot limit reads to the workspace, executables
and runtime files with the `codex_security_patchflow` profile.

Build the local marketplace from the repository root.

```sh
pnpm --dir sdk/typescript install --frozen-lockfile
pnpm --dir plugins/codex-security/mcp-app install --frozen-lockfile
pnpm --dir sdk/typescript run build:plugin:patchflow
```

For the [offline demo](#try-it-offline), skip installation. For live runs,
use a test profile because this build shares the standard plugin’s name.

```sh
codex plugin marketplace add ./.internal/patchflow
codex plugin add codex-security@patchflow-preview
```

You can also run the [helper](../plugins/codex-security/mcp-app/src/multi-pass/plugin.ts)
directly with a trusted `PATH` or `CODEX_CLI_PATH` and temporary space outside
the checkout.

```sh
node .internal/patchflow/plugins/codex-security/skills/patchflow/generate.mjs /path/to/repo /path/to/finding.md
```

Progress goes to stderr. Read JSON on stdout. For `accepted`, inspect
`commit`, `candidate.output.patch`, `candidate.report`, `rating` and
`justification`. A `failed` result has no patch. Execution errors exit nonzero.

## Try it offline

This POSIX demo uses a [synthetic app server](../scripts/fixtures/patchflow-app-server.mjs)
without model calls. Use a private temporary directory outside Git checkouts.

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

The first run writes a patch scoring 9/10. The second returns `winner: null`
and writes nothing. Both check for nine distinct processes.
