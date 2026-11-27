# Distribution verification

Date: 2026-11-27 (Asia/Shanghai).

## Existing repair evidence

The repaired local plugin completed 113 regression tests: 113 pass, 0 fail, 0 cancelled, 0 skipped, 0 todo, exit code 0, using DSH's Node 24.21.0. Coverage includes the early `session_turn_limit_exceeded` fallback, persisted rollover intent, reload recovery, initial write failure and stale error protection, plus the existing handoff, identity, workspace, RPC and navigation tests.

A previous installed-runtime integration completed with:

```text
PASS real installed Gateway/Connection: discovery, named args, owner fence, cancellation, carrier envelope, disposal
```

This exercised real Cordis/Gateway/Connection services in memory, not real HTTP authentication or full desktop navigation.

## Distribution changes

Runtime `lib/*.js` modules and `cordis.patch.yml` are copied byte-for-byte from the repaired local plugin. The distribution adds package metadata, original SVG artwork, English/Chinese titles and portable installation documentation. A test fixture's example user directory is anonymized in both its input and assertions. Local screenshots, diagnosis scripts, conversation identifiers, private verification history, machine state and credentials are excluded.

The source repository includes tests and its lockfile. The npm-format tarball is restricted by the manifest's `files` list to runtime modules, bundle patch, locale metadata, icon and public documentation. It has no install or build lifecycle scripts.

## Remaining environment checks

- Another computer still needs its own DSH plugin-manager installation and activation check.
- Rendered metadata/icon and compact status-bar placement require visual inspection in that computer's DSH client.
- Natural rollover desktop navigation, re-enable control and supplier-side counter reset have not received complete end-to-end acceptance.
- Exact provider/model and gateway-route matching is deliberate. A different gateway needs an explicit `identityBaseURL`; a new session does not reset account or global quotas.

No target-machine installation or supplier-side success is implied by local tests or by publishing this repository.
