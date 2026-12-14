# Contributing

## Running the checks locally

```sh
npm ci --ignore-scripts   # test dependencies (jsdom)
npm test                  # node --test test/*.test.js
find . -type f -name '*.js' -not -path './.git/*' -not -path './node_modules/*' -print0 | xargs -0 -n1 node --check
python3 build-aux/gen-firefox-manifest.py --check
```

CI (`.github/workflows/check.yml`) additionally runs the staged
`web-ext lint`, the sentrux architecture rules, and a diff of
`test/fixtures/manifest-url-candidates.json` against Grab main. A change
that touches `manifest.json` must keep `manifest.firefox.json` in sync
(regenerate it, don't hand-edit the copy).

## Pull request rules

Every PR body follows `.github/pull_request_template.md`: **What**, **Why**,
and **Verification** sections, with all six checklist boxes ticked (or
N/A-justified in the Evidence line). The `pr-rules` workflow enforces this
and fails the PR while a section is missing or a box is unticked.

- **One finding/cluster per PR.** Bundle only what shares one root cause;
  list any residuals in What. Large fixes split by file/flow, not by size.
- **Tests first.** New behavior and bug fixes land with tests in
  `test/*.test.js` committed before the fix and observed failing by name
  (`node --test` locally and/or in CI). Existing test files follow the
  jsdom/vm harness already in use — extend those, don't add a new framework.
- **Use the extension/JS skills.** Extension-architecture changes
  (manifest, content scripts, MAIN/isolated worlds, messaging, storage,
  permissions, workers) follow the `browser-extension-builder` skill;
  nontrivial JavaScript follows `javascript-pro` (async/await error
  handling, sender/shape validation, no unhandled rejections).
- **Review before pushing.** Self-review for correctness, readability,
  architecture, security, and performance. Changes touching trust
  boundaries (page MAIN-world messages, pairing secret handling, handoff
  URLs, host classification) get the security lens: page-world code is
  untrusted input, and the pairing secret's lifecycle (verify, rotate,
  unpair) must hold on every path that uses it.
- **Manifest changes are security changes.** New permissions,
  host_permissions, or externally-connectable messages must be justified
  in What. The pairing secret never goes into page-accessible storage,
  logs, or URLs.
- **Keep the tree in sync.** `manifest.firefox.json` regenerated when
  `manifest.json` changes; the URL-candidates fixture stays byte-identical
  to Grab's copy.

Docs/workflow/release/formatting-only PRs may instead declare
`Rules exception: <docs|workflow|release|formatting> — <reason>` in Why;
the checklist is then waived (sections still required) and the reviewer
confirms the exception is legitimate. Never for code-logic changes.
