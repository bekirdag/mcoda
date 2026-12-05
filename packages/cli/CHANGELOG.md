# Changelog

## 0.1.135-codali.49

- Ships with @mcoda/codali 0.1.135-codali.49.

## 0.1.135-codali.48

- Ships with @mcoda/codali 0.1.135-codali.48 (no other changes in this package).

## 0.1.135-codali.47

- Ships with @mcoda/codali 0.1.135-codali.47 (no other changes in this package).

## 0.1.135-codali.43

- Ships with @mcoda/codali 0.1.135-codali.43 (no other changes in this package).

## 0.1.135-codali.42

- Ships with @mcoda/codali 0.1.135-codali.42 (no other changes in this package).

## 0.1.135-codali.41

- Ships with @mcoda/codali 0.1.135-codali.41 (no other changes in this package).

## 0.1.135-codali.40

- Remove forced mswarm telemetry consent and data collection. mcoda now works
  right after `npm install`: no postinstall consent prompt, no consent gate on
  any command, and no free-client/consent registration with mswarm. The bundled
  `MSWARM_DATA_COLLECTION_TERMS.md` and the postinstall script are gone.
  `mcoda setup` only prints optional next steps; `mcoda consent` is a local
  no-op that removes consent tokens left by older releases. `mcoda telemetry`
  now controls local token recording only (nothing is ever uploaded).

## 0.1.132 - 2026-10-16

- Fix `mcoda setup` failing with `SQLITE_READONLY` after consent acceptance by
  removing the consent flow's dependency on a writable local agent database.

## 0.1.94 - 2026-07-16

- Generate portable release-archive tarballs with rewritten mcoda workspace
  dependencies and enforce the behavior in packaging guardrails.
- Execute Windows pnpm command shims through `ComSpec` during package checks.
- Keep trusted npm publication on a deterministic Node-20-compatible npm CLI.

- Initial npm packaging scaffold for the mcoda CLI.
- Added bundled mswarm consent terms plus guided `mcoda setup`/postinstall consent bootstrap for installed CLI packages.
- Add `mcoda self-hosted` client identity flags and show node allowlist
  metadata returned by mswarm.

## 0.1.78

- Added owner-local GPU job commands: `mcoda gpu list`, `mcoda gpu ops`, and GPU-aware `mcoda job artifact upload|run|status|logs|events|artifacts|cancel|retry`.
- Added README and usage docs for the generic GPU job connection flags and environment fallbacks.

## 0.1.76

- Added top-level help aliases: `mcoda help`, `mcoda --help`, `mcoda -h`, and `mcoda -H`.
- Release v0.1.76.

## 0.1.9

- Release v0.1.9.

## 0.1.8

- Initial public release of the mcoda CLI.
