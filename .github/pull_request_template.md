## What

<!-- One finding/cluster per PR. What changed, in your own words. -->

## Why

<!-- The bug/request/evidence behind it. Link issues or prior PRs. -->

Rules exception: <type> — <reason>

<!-- Leave the line above exactly as-is for normal PRs. For PRs that
     legitimately skip the testing rules below (docs-only,
     workflow-only, release-prep, formatting-only), replace <type>
     with one of: docs, workflow, release, formatting — and give the
     reason after the dash. The pr-rules gate then waives the
     checklist (sections are still required) and the reviewer
     confirms the exception is legitimate. Never use it for code-logic
     changes. -->

## Verification

<!-- Every box below is mandatory unless a valid Rules exception
     above applies: the `pr-rules` CI job fails the PR while any box
     is unticked or any section above is missing. Tick a box only
     when actually done. Where an item truly cannot apply, tick it
     and say N/A + why in the Evidence line. -->

- [ ] Writing: followed repo JS style (`node --check` clean, no new dependencies or manifest permissions without justification in What, no secrets in logs/URLs/page-accessible storage, errors carry context); extension-architecture changes follow browser-extension-builder and nontrivial JS follows javascript-pro
- [ ] Review before pushing: self-reviewed per code-review-and-quality (correctness, readability, architecture, security, performance), with the security lens on trust-boundary changes (page MAIN-world input untrusted, pairing-secret lifecycle); findings fixed or listed in Evidence
- [ ] Testing (TDD): tests committed first (`test/*.test.js`) and observed failing by name before the fix (`node --test` locally and/or in CI)
- [ ] CI green on the final tip: syntax check, firefox-manifest sync, web-ext lint, sentrux, Grab fixture diff, `npm test`, and this pr-rules gate all pass
- [ ] Security/privacy: the pairing secret and credentials never reach page-accessible storage, logs, or URLs; new permissions/host permissions/messages justified in What
- [ ] Scope: one finding/cluster only; any bundled residuals are listed in What

Evidence (CI run links, red-by-name test names, review notes, N/A justifications):
