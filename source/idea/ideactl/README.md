# ideactl

`ideactl` is the TypeScript CDK administrator and cluster CLI for IDEA. It is
shipped with the control-plane CLI in one image, not as a separately deployed
service. Deployed clusters already hold its templates, so changes keep the
construct tree, logical IDs, ordering and types stable unless a release means
to change them.

## Layout

| Path | Purpose |
| --- | --- |
| `src/cdk/` | CDK app, base stack, stack implementations, constructs, policy rendering, code assets, and replayable synth reads. |
| `src/config/` | Cluster-settings access, values/config generation, ARN construction, and AMI selection. |
| `src/cli/` | The `ideactl` command tree and CDK invocation helpers. |
| `src/lambda/` | Custom-resource and event handler ports, with shared CloudFormation response support in `commons/`. |
| `src/util/` | Compatibility helpers such as identifiers, names, hashes, and YAML handling. |
| `resources/` | Config templates, policies, CDK inputs, Lambda sources, installer parameters and integration-test data, copied into `dist/resources` during a build. |
| `resources-ecs/` | The container control plane's observability specification. |
| `tools/day-zero/` | Offline rehearsal of a new-cluster install, which also writes the sample cluster fixture. |
| `tools/e2e/` | Opt-in tools for exercising a deployed control plane through its public endpoints. |
| `test/` | Focused `node:test` suites, one directory per area under test. |

## Compatibility pins

`package.json` is a compatibility surface, not a dependency wishlist. Exact
pins keep CDK-generated logical IDs, singleton resources, asset conventions,
and bootstrap behaviour reproducible. Keep the CDK library, CDK CLI,
constructs, and compliance package aligned with the recorded templates; do not
refresh one independently. The renderer, YAML parser, CLI parser, and SDK
clients have compatibility version constraints so their parsing and request
behaviour cannot drift.

Use the installed Node runtime's native TypeScript stripping for focused tests;
do not compile first:

```sh
node --test 'test/stacks/*.test.ts'
```

The project is ESM. Relative imports use `.ts` extensions, type-only imports
use `import type`, and TypeScript must remain erasable: no enums, namespaces,
or parameter properties. Use Node built-ins before adding a dependency.

## Sample cluster

The stack and config tests run against `test/fixtures/sample-cluster/`: the
settings, modules, synth reads and CDK context of a made-up cluster named
`sample-one`, with placeholder ids and a placeholder account. It came from the
day-zero rehearsal of `values.yml` with every published id swapped for a
synthetic one. Committed test data must be synthetic; never copy a real
cluster's settings or templates into `test/`.

Goldens such as `test/config/fixtures/policy-golden.json` are rendered from
that fixture. Regenerate one with `IDEACTL_UPDATE_GOLDEN=1 node --test <file>`
and read the diff before committing it.

## Lambda handlers

Each ported handler lives in `src/lambda/<function>/index.ts`. Keep the
exported production `handler` thin and put injectable collaborators behind a
factory when calls or responses need observation. The shared
`src/lambda/commons/cfn-response.ts` module defines the CloudFormation event
shape and sends success or failure responses with the same response semantics
as the Python helper.

A handler test provides a synthetic event and context, injects SDK and response
recorders, then asserts the request payload, response status, physical ID, and
failure behaviour. It must cover every relevant CloudFormation request type
when Python treats them differently. For example:

```sh
node --test 'test/lambda/*.test.ts'
```

## End-to-end tools

The E2E tools are deliberately separate from the offline tests. They contact an already
deployed control plane over its load-balancer or gateway endpoint, accept
credentials only by a password-file path, cache tokens locally per user, and
verify TLS unless `--insecure` is explicitly supplied.

- `api.ts` makes one namespace request and routes it to the appropriate API.
- `load-api.ts` drives the portal-like API request mix and reports latency and
  error percentiles.
- `load-gateway.ts` opens, holds, and reports TLS gateway connections.
- `load-jobs.ts` submits a bounded burst of short scheduler jobs and polls for
  completion.

Inspect their accepted flags before running a load against a deployment:

```sh
node tools/e2e/api.ts --help
node tools/e2e/load-api.ts --help
node tools/e2e/load-gateway.ts --help
node tools/e2e/load-jobs.ts --help
```

## Hygiene and completion

Do not make credentialed calls while developing the port. Real fixture
directories are ignored; do not place account identifiers, resource
identifiers, deployment hostnames, production cluster names, personal data, or
external-assistant names in tracked source, tests, tools, scripts, or images.
Use synthetic identifiers and `example.invalid` hosts in committed tests.

A stack is declared done only after its offline fixture run prints a `PARITY`
line with zero missing resources, zero extra resources, and zero hard property
differences (asset notices are allowed), and a credentialed live
`ideactl cdk diff` reports `There were no differences`. Exercise the additional
synth-shaped fixtures for branches the recorded deployment does not cover
before calling the port complete.
