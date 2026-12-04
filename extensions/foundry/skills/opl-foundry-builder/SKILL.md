---
name: opl-foundry-builder
description: Guide scaffolding, v2.3 Open-Base manifest conformance validation, frozen evaluation, non-weakening comparison, and CAS promotion/rollback via OPL Foundry.
---

# OPL Foundry Builder

## Scope and Invariants

1. **Single Source Manifest (`opl.package.v2`)**: Every package must declare a strict `opl-package.json` with kebab-case `identity.id`, SemVer `identity.version`, bilingual `zh-CN`/`en-US` `name` and `summary`, and valid relative POSIX paths without symlinks or root escapes.
2. **Zero-Touch Studio & Open-Base Readiness (`v2.3`)**: Standard `agent` packages should declare bilingual `routing_summary`, `default_prompts`, `home_shortcuts` (`target.kind = "agent"`), `host_hints.codex.sync_enabled = true`, and a magic-verified PNG/WebP/JPEG `identity.icon` (`<= 256 KB`) so `opld` and OPL Studio mount the seat, inline icon, and starter card without host code edits.
3. **Carrier-Agnostic Stages & Generic Skill Composition**: Stage manifests (`agent/stages/manifest.json`) must stay carrier- and model-agnostic (never hardcoding `executor` or `model`) and reference cross-package skills via `dependency_skill_ids` (never deprecated `scholar_skill_ids`). Reuse `opld`-injected Guest SDKs (`opl_client.helpers` / `@opl/guest-sdk`) with stdlib fallbacks rather than duplicating framework wheels.
4. **Zero Source Mirror Pollution**: Agent and capability repos must never keep legacy `plugins/<name>/` source mirror directories alongside `opl-package.json`.
5. **Immutable Evaluation & Non-Weakening Policy**: Candidate comparisons must preserve frozen `public_cases`, `protected_requirements`, gate operators/thresholds, and `regression_tolerance`. Never weaken evaluation rules to force a pass.
6. **External State Separation & CAS**: All Foundry run ledgers, version records, and activation pointers belong under `${OPL_STATE_DIR:-~/.opl/state}/foundry/` so target package digests (`opl-release.lock.json`) remain deterministic. Medium/high-risk promotions and all rollbacks require an explicit `--authority-receipt-ref` and matching `--expected-revision` CAS check.
