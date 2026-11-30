# SDK dependency security audit (2026-11-03)

## Current implementation result

The subsequent native questionnaire selected **Trial patched pins**:
SDK-scoped **Zod 4.6.7** and **qs 6.16.2**, replacing the earlier 4.5.1/6.14.3
pins. The manifest and lockfile are updated. Clean installation, strict typing,
both real SDK validators/builds, both generated-contract tests and bounded
SDK helper/schema compatibility checks pass. Both metadata objects are unchanged.

The full audit has **eight affected dependency records**: four moderate,
four low, **zero high/critical**, and no Zod/qs findings. It still exits 1.
Remaining records trace to the unchanged browserify/glob/minimatch and elliptic
chains. No forced major update or cryptographic substitution was applied.
Historical snapshots and the current trial are separated below.

## Scope and method

Public npm registry metadata and GitHub advisory records were checked on November 3, 2026. The report combines primary-source research, installed consumer dependency paths, actual SDK compatibility checks and full npm audits. It is not a new audit of the separate Cortex server. Both the earlier 4.5.1/6.14.3 pins and the current 4.6.7/6.16.2 trial were installed and exercised; other published candidates were not automatically substituted.

## Registry and SDK pins

The `@superhuman/plugins-sdk` registry record lists 1.19.0 as latest, published 2026-10-29. It pins `zod` 4.3.6, `qs` 6.16.0 and `browserify` 17.0.1 as dependencies, and declares pnpm overrides for minimatch branches (<3: 3.1.4; 5: 5.1.8; 9: 9.0.7; 10: 10.2.3). It has no `elliptic` override. SDK 1.19.0 does not resolve the cited Zod or qs advisories: both exact pins are below the relevant patched version. Its minimatch overrides are below the current fixes shown by the registry/advisory (except the override's own stated 3.1.4 is also below 3.1.5); actual installed dependency graph is needed to assess exposure.

Registry versions observed:

| Package | Version/pin | Registry candidate(s) available as of audit |
|---|---:|---|
| `@superhuman/plugins-sdk` | installed 1.19.0 | 1.19.0 latest |
| `zod` | SDK pin 4.3.6 | 4.6.7 latest; advisory-patched 4.6.6 |
| `qs` | SDK pin 6.16.0 | 6.17.1 latest; 6.16.1 and 6.16.2 are patched same-major releases |
| `minimatch` | SDK override branches above | 11.0.4 latest; 3.1.5, 5.1.9, 9.0.9 and 10.2.6 also exist in registry. The cited advisory's official first-patched release is 11.0.1. |
| `glob` | SDK devDependency 11.1.0 | 14.0.3 latest; 11.1.0 remains published |
| `browserify` | SDK dependency 17.0.1 | 17.0.1 latest |
| `elliptic` | no SDK direct pin/override in SDK metadata | 6.6.1 latest; no patched release identified in cited advisory |

The SDK registry metadata is authoritative for its published direct pins and declared overrides, not proof of the consuming application's resolved transitive tree. Registry package records: https://registry.npmjs.org/@superhuman%2fplugins-sdk, https://registry.npmjs.org/zod, https://registry.npmjs.org/qs, https://registry.npmjs.org/minimatch, https://registry.npmjs.org/glob, https://registry.npmjs.org/browserify, https://registry.npmjs.org/elliptic.

## Advisory verification

| Advisory | GitHub record | Affected / fixed | Severity and dates | Maintenance implication |
|---|---|---|---|---|
| GHSA-mrhx-c7xc-m3w5 (Zod collection memory exhaustion) | https://github.com/advisories/GHSA-mrhx-c7xc-m3w5 | `< 4.6.6`; first patched 4.6.6. SDK pin 4.3.6 is affected. | High, CVSS 7.5; published 2026-10-01, updated 2026-10-23. | 4.6.6 is same Zod 4 major. Maintainer release notes identify the fix as checking array, set and map size bounds before parsing elements. This establishes available same-major candidate, not compatibility with consumer usage. https://github.com/colinhacks/zod/releases/tag/v4.6.6 |
| GHSA-6pq8-jhm2-2vcw (qs comma array stringify DoS) | https://github.com/advisories/GHSA-6pq8-jhm2-2vcw | `>= 6.7.0, <= 6.16.0`; first patched 6.16.1. SDK pin 6.16.0 is affected. | Moderate, CVSS 5.3; published 2026-10-27, updated 2026-10-29. | 6.16.1 is a same-major fix. Current registry also has 6.16.2 and 6.17.1. Maintainer release: https://github.com/ljharb/qs/releases/tag/v6.16.1; changelog: https://github.com/ljharb/qs/blob/main/CHANGELOG.md. |
| GHSA-g3hv-75wg-m249 (minimatch globparts amplification) | https://github.com/advisories/GHSA-g3hv-75wg-m249 | GitHub API range `< 11.0.1`, first patched 11.0.1; maintainer advisory specifically describes 10.2.6 as affected and reports patched 11.0.1. | Moderate; API record published 2026-10-30, updated 2026-10-30. Maintainer advisory says published 2026-10-27. GitHub API CVSS score/vector absent. | First-patched 11.0.1 changes major from minimatch 10, so it is not a same-major upgrade. Registry has later same-major lines, but the sources checked do not identify 10.x or other major patched releases for this advisory; do not infer a backport. Maintainer record: https://github.com/isaacs/minimatch/security/advisories/GHSA-g3hv-75wg-m249; release: https://github.com/isaacs/minimatch/releases/tag/v11.0.1. |
| GHSA-848j-6mx2-7j84 (elliptic risky cryptographic primitive) | https://github.com/advisories/GHSA-848j-6mx2-7j84 | `<= 6.6.1`; first patched version is null. | GitHub severity Low; CVSS 3.1 score 5.6; published 2026-01-08, updated 2026-01-09. | Registry latest remains 6.6.1, the affected upper bound; no patched release is identified by the advisory. The GitHub record links maintainer issue https://github.com/indutny/elliptic/issues/321. No fixed version can be recommended from these sources. |

The qs issue is a synchronous uncaught TypeError when comma-format stringification receives an array element with a non-callable own `toString`; exploitability depends on attacker influence over data later serialized that way and missing synchronous error handling. Zod concerns oversized unbounded constrained-collection validation and issue accumulation. Minimatch concerns attacker-controlled glob pattern growth with `optimizationLevel >= 2`. Elliptic concerns incorrect ECDSA signatures/secret-key exposure; assess actual cryptographic use and reachable code separately.

## Migration and compatibility notes

- Zod 4.3.6 to 4.6.6/4.6.7 stays within major 4. The maintainer's v4.6.6 release notes describe the array/set/map bound fix, but no application compatibility test was run; same-major is not a compatibility guarantee.
- qs 6.16.0 to 6.16.1 (or later 6.x) stays within major 6. The advisory's specific remedy is released in 6.16.1. No consumer compatibility test was run.
- Minimatch advisory's first patched version is 11.0.1, a major bump from 10.x. Do not treat SDK's existing 10.2.3 override as fixed for the cited issue. Whether the consuming tree can use 11.x depends on parent ranges/API use; unverified here.
- Browserify and glob were checked for current npm availability because requested, but no advisory in this task identifies them as affected and no migration recommendation follows from their latest tags alone.
- The latest SDK metadata remains 1.19.0 as checked; it still pins Zod 4.3.6 and qs 6.16.0. Thus upgrading to that SDK version does not, by itself, resolve these two advisories. Its declared minimatch overrides are not a verified resolution for the cited minimatch advisory.
- Elliptic has no patched candidate in the advisory record or a later registry version as of this check. A maintained replacement or mitigation requires a separate usage/dependency-path review; no migration choice is established here.

## Installed consumer tree and concrete usage

The parent investigation read the installed manifests and SDK JavaScript, not
just registry metadata. The relevant resolved paths are:

```text
@superhuman/plugins-sdk 1.19.0
  -> zod 4.3.6
  -> qs 6.16.0
  -> browserify 17.0.1
       -> glob 7.2.3 (browserify requires ^7.1.0)
            -> minimatch 3.1.5 (glob requires ^3.1.1)
       -> crypto-browserify 3.12.1
            -> browserify-sign 4.2.6 -> elliptic 6.6.1
            -> create-ecdh 4.0.4     -> elliptic 6.6.1
```

Browserify, crypto-browserify, browserify-sign and create-ecdh are already at
their registry latest versions as checked. The latter two still depend on
elliptic. A routine same-version refresh does not remove that chain.

The installed glob is **7.2.3**, not the SDK repository's devDependency 11.1.0.
The consuming project does not install its dependency's development tree or
inherit that package's pnpm overrides. The published 3.x minimatch override is
specifically `<3.1.4 -> 3.1.4`; the actual consumer already resolves 3.1.5.
The advisory's published fix is still 11.0.1. Forcing that major into glob 7's
`^3.1.1` contract is not a compatible patch update.

SDK source inspected:

- `integrations/node_modules/@superhuman/plugins-sdk/dist/testing/upload_validation.js`:
  real metadata validation uses Zod, including MCP limits.
- `dist/cli/pack_settings_schemas.js`, `dist/cli/connector_access.js` and
  `dist/suggestions.js`: additional Zod schema consumers.
- `dist/helpers/url.js`: uses `qs.parse` and `qs.stringify` with
  `{ addQueryPrefix: true }`, not the advisory's comma-format option.
- `integrations/node_modules/glob/common.js`: consumes `minimatch.Minimatch`
  through the legacy glob contract.

The inspected SDK Zod consumers did not reference `_def`, `_zod` or
`ZodFirstPartyTypeKind`. That supports a small same-major trial, not a guarantee
that every SDK API is compatible. The installed minimatch 3 source does not
contain the named `optimizationLevel`/`firstPhasePreProcess` implementation from
the advisory's 10.2.6 description. This range-versus-implementation discrepancy
needs separate assessment; it does not justify suppressing the audit record.

GitHub's global advisory API was rechecked directly. Scores above are CVSS 3.1
where present; CVSS 4.0 scores are Zod 8.2, qs 6.3, minimatch 6.9 and elliptic 2.9.
The qs global API publication is October 27, 2026; the maintainer-advisory
publication shown on its web page is October 14, 2026. Those are different
publication events, not a patched-version disagreement.

## Original narrow proposal - now exercised by the patched-pin trial

Trial two same-major replacements, scoped to this exact SDK version in the
standalone consumer workspace:

```json
{
  "overrides": {
    "@superhuman/plugins-sdk@1.19.0": {
      "zod": "4.6.7",
      "qs": "6.16.2"
    }
  }
}
```

Zod 4.6.7 includes the 4.6.6 fix. qs 6.16.2 stays on the SDK's existing 6.16
minor line and includes the 6.16.1 fix, without selecting the newer 6.17 line.
Candidate release evidence:
https://github.com/colinhacks/zod/releases/tag/v4.6.7 and
https://github.com/ljharb/qs/releases/tag/v6.16.2.

The override belongs in `integrations/package.json`, not in vendor files or
the Cortex server manifest. npm supports ancestor/version-scoped overrides and
only honors them from the consuming project's root manifest:
https://docs.npmjs.com/cli/v12/configuring-npm/package-json/#overrides.

After the user selects this path:

1. Add only these scoped overrides and regenerate the consumer lockfile.
2. Run the existing strict typecheck, both SDK validators/builds and both
   generated-contract tests; compare the meaningful metadata fields.
3. Verify the affected SDK URL helper behavior and metadata rejection behavior
   with bounded inputs. Do not treat a version pin as proof of API compatibility.
4. Run the full dependency audit again and retain its real exit status and
   remaining dependency paths. Do not claim a clean audit from fixing Zod alone.
5. Verify a clean install, then report the remaining glob/minimatch and elliptic
   findings separately. Do not force a major minimatch upgrade or substitute a
   cryptographic implementation as part of these two narrow fixes.

That initial research-only pass changed no dependency manifest, lockfile or
installed package. The first implementation used different exact user-selected
pins; the later patched-pin trial subsequently exercised this original proposal.

## Earlier exact-pin implementation - 4.5.1/6.14.3, now superseded

The native questionnaire answer and its accompanying comment explicitly requested
Zod 4.5.1 and qs 6.14.3. The receipt is in `cortex-decisions.md`. The effective
consumer manifest contains:

```json
{
  "overrides": {
    "@superhuman/plugins-sdk@1.19.0": {
      "zod": "4.5.1",
      "qs": "6.14.3"
    }
  }
}
```

`npm install` regenerated the consumer lockfile. A subsequent
`npm ci && npm run check` plus the bounded SDK compatibility probe exited 0:

- Strict TypeScript checking passed.
- Both real SDK validators and both real builds passed.
- Both generated deployment-contract tests passed.
- SDK URL-helper output matched the original version's output.
- Both actual Pack metadata objects validated; empty and 17-item search lists
  were rejected at `mcpServers[0].searchToolNames`.
- Omission of the search field was accepted before and after the pin changes.
- Both generated metadata JSON objects remained unchanged.

Correction to earlier integration guidance: the SDK rejects an explicitly empty
search list, but does not require the field to be present. The user's selected
AgentBridge context-tool registration was retained; no search behavior changed.

The final audit has these affected records:

| Severity | Packages |
|---|---|
| High | `@superhuman/plugins-sdk` (propagated), `zod` |
| Moderate | `body-parser`, `browserify`, `express`, `glob`, `minimatch`, `qs`, `url` |
| Low | `browserify-sign`, `create-ecdh`, `crypto-browserify`, `elliptic` |

The SDK's effective qs is 6.14.3. Its affected qs copies appear under the SDK
itself, body-parser, express and url. The requested version remains in the
published `>=6.7.0, <=6.16.0` affected range; Zod 4.5.1 remains below 4.6.6.
No audit failure was hidden or converted into a passing security result.

The qs downgrade also exposes three additional advisory conditions that did not
include the previous 6.16.0 version:

| Advisory | Condition | Affected range reported by npm |
|---|---|---|
| [GHSA-q8mj-m7cp-5q26](https://github.com/advisories/GHSA-q8mj-m7cp-5q26) | Null/undefined comma-format array entries with `encodeValuesOnly` cause a TypeError/DoS | `>=6.11.1 <=6.15.1` |
| [GHSA-x5fp-wj9c-mxmx](https://github.com/advisories/GHSA-x5fp-wj9c-mxmx) | Array-limit bypass through bracket-key comma parsing | `>=6.14.2 <=6.15.3` |
| [GHSA-4mjr-xmp4-gh2g](https://github.com/advisories/GHSA-4mjr-xmp4-gh2g) | Attacker-controlled `isBuffer` denial of service | `>=2.2.5 <6.16.0` |

All three are moderate. They are in addition to the previously recorded qs
comma-array/non-callable-`toString` advisory. The new `body-parser`, `express`
and `url` package records are propagation through their affected qs copies;
the advisory identities and affected-package count are distinct measurements.

Preserved deep package versions: browserify 17.0.1, glob 7.2.3,
minimatch 3.1.5, crypto-browserify 3.12.1, browserify-sign 4.2.6,
create-ecdh 4.0.4 and elliptic 6.6.1. No patched elliptic release or
parent-compatible minimatch update was substituted. The separate Cortex server
manifest remained byte-for-byte unchanged; hosting/access settings, publication
and live database state were not touched.

Retained local scripts and evidence are under
`.omo/evidence/cortex-integration-20261103/sdk-remediation/`.

## Verified patched-pin trial - 4.6.7/6.16.2

The user's next questionnaire selection was **Trial patched pins**. Registry
lookups confirmed both versions, and current GitHub advisory records still
identify Zod 4.6.6 and qs 6.16.1 as the relevant fix floors. The scoped override
shown in the original proposal is now the effective manifest configuration.

`npm install` updated the consumer lockfile. A clean
`npm ci && npm run check` exited 0: strict TypeScript checking, both SDK
validators/builds and both generated-contract tests passed (two tests,
zero failures). A separate fresh Node process confirmed that the SDK actually
resolved Zod 4.6.7 and qs 6.16.2, avoiding a stale cached lookup to the removed
nested qs directory.

Before/after SDK URL-helper output and valid/invalid metadata behavior matched.
Both full generated metadata objects, the separate Cortex server manifest and
all seven recorded deep package versions were unchanged. No access, hosting,
publication or live database change was performed.

Audit snapshots:

| Observation | Effective Zod / qs | Low | Moderate | High | Total | Exit |
|---|---|---:|---:|---:|---:|---:|
| Earlier exact-pin completed run | 4.5.1 / 6.14.3 | 4 | 7 | 2 | 13 | 1 |
| Fresh immediate pre-trial audit | 4.5.1 / 6.14.3 | 4 | 4 | 2 | 10 | 1 |
| Current patched-pin full audit | 4.6.7 / 6.16.2 | 4 | 4 | 0 | 8 | 1 |

The fresh pre-trial audit was run before package writes in this trial. Its
rollup differed from the prior completed run; that historical 13-to-10
difference is not attributed to the patched-pin changes. The controlled
comparison for this trial is 10 to 8, with highs reduced from two to zero.

Current remaining records:

| Severity | Record | Path/reason |
|---|---|---|
| Moderate | `@superhuman/plugins-sdk` | Propagated through browserify |
| Moderate | `browserify` | Propagated through glob |
| Moderate | `glob` | Propagated through minimatch |
| Moderate | `minimatch` | GHSA-g3hv-75wg-m249 |
| Low | `browserify-sign` | Propagated through elliptic |
| Low | `create-ecdh` | Propagated through elliptic |
| Low | `crypto-browserify` | Propagated through the signing/ECDH packages |
| Low | `elliptic` | GHSA-848j-6mx2-7j84 |

These eight package records represent two advisory families, not eight distinct
exploits. The full audit was not suppressed or made green by omitting dev
dependencies. Retained trial evidence:
`.omo/evidence/cortex-integration-20261103/sdk-patched-trial/verification.md`.

## Uncertainties and limits

The report includes full consumer audit snapshots and bounded compatibility
checks, not complete SDK behavior coverage, exploit testing or real Go
acceptance. It does not prove vulnerable-code reachability or the contents of
every shipped runtime path. The minimatch advisory has a broad affected range
while its implementation description focuses on 10.2.6; that discrepancy does
not justify suppressing the installed legacy-branch finding. Remaining
dependency migrations require separate investigation and validation.
