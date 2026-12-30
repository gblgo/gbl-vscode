# GBL VS Code Extension

The extension runs the [standalone GBL CLI](https://github.com/gblgo/cli) by
absolute path. Your Go module selects the framework, including local replacements.

## Requirements

- Go 1.27 or later and VS Code 1.85 or later
- The Go extension (`golang.Go`), declared as a required extension dependency
- Delve for debugging; install it using the Go extension's tool installation UI
- A trusted workspace containing an application main package and a Go module
  that selects GBL

GBL requires the Go extension to activate. Both extensions are disabled in
Restricted Mode. Open a trusted workspace to use GBL commands and completions.

## Application configuration

Open `application.yaml`, `application.yml` or a profile such as
`application-dev.yaml`. Use **Ctrl+Space** in a block mapping under `gbl`
to suggest properties for the current section. After a colon and a space,
completion offers known values such as log levels and booleans. The catalog
covers Boot, Cloud, Alibaba and Contrib. It skips existing sibling keys and
leaves custom business settings alone. No separate YAML extension is required.

## Debug several services

Open a workspace containing two or more GBL main packages. Give each
service its own listening port and configure its dependencies as usual.
Run **GBL: Debug Services**, select the packages and confirm. Alternatively,
select their directories together in Explorer and use the context menu.
The picker remembers the last selection for this workspace.

Each service gets a separate Go debug session, working directory and GBL
overlay. Use the Call Stack panel to switch services and step through a
generated client into its source. **GBL: Stop Debugging Services** stops
only the sessions in this group. Nested modules and multiple workspace
folders are supported. The single-application directory preference applies
to ordinary launches. Group debugging uses all discovered services.

## Annotation editing

In a Go line comment above a handler:

- Type `// @` to open a dropdown with `Get`, `Post`, `Put`, `Patch`, `Delete`,
  `Head` and `Options`. No type is inserted until you choose one.
- Continue typing to narrow the choices: `@P` still offers `Post`, `Put` and
  `Patch`; `@Po` has only one match and completes `Post`; `@Ge` completes `Get`.
- Selecting or completing a type inserts its path argument with an editable
  `/path` placeholder. Existing arguments are preserved when completing a name.
- The CLI automatically discovers the entire entry package and eligible subpackages
  in the same module. Completion offers `Group` above a package declaration.
  It offers no directives above `func main()`, in tests, strings or block comments.
- Undo, redo and deletion do not automatically insert a directive.

Supported directives and their quoted arguments are highlighted inside line
comments with theme-aware editor decorations, even when Go semantic highlighting
classifies them as comments. Other Go semantic highlighting remains unchanged.
Full handler snippets use `gblGet`, `gblPost`, `gblPut`, `gblPatch`,
`gblDelete`, `gblHead` and `gblOptions`. Use `gblGroup` for a package route prefix.
These prefixes do not conflict with the annotation dropdown.

## Microservice annotations

Complete `@Client` or `@Mapper` above an interface. Inside a client, HTTP methods
take a path. Inside a mapper, `@Select`, `@Insert`, `@Update` and `@Delete` take
SQL with named parameters. Above a package function, choose `@BeforeRequest`,
`@Consumer`, `@Async`, `@Worker`, `@Transactional` or `@GlobalTransactional`. On a struct, `@TCC("inventory.reserve")` registers a Seata action with the GBL CLI.

For RocketMQ, use `github.com/gblgo/contrib/mq/rocketmq` and complete
`gbl.mq.rocketmq` in `application.yaml`. Use the matching CLI from source
until v0.2.1 is published. The CLI generates subscriptions for `@Consumer`
handlers. Existing `gbl.cloud.rocketmq` sections retain field completion
for applications pinned to the legacy Cloud Alibaba adapter.

In `application.yaml`, the plugin completes `gbl.cloud.seata.mode` and the related `postgres-dsn`, `saga-config` and `saga-resources` keys.
Completing a name preserves existing arguments, including a Seata timeout.

HTTP handler comments also support `@Operation`, `@Description`, `@Tag`,
`@Param("id", "User number")`, `@Response(200, "Success")` and `@Hidden`.
The Swagger adapter reads `doc` and `example` directly from struct fields.
Use `@Async` for custom task submission and `@Worker` for dedicated consumer
loops. See the [queue example](https://github.com/gblgo/examples/tree/main/microservices/governance/order-service).

Start from `gblClient`, `gblMapper`, `gblConsumer`, `gblTransactional` or
`gblGlobalTransactional`, then adapt the model, SQL and service names. Use the
matching GBL CLI and import the corresponding adapter in the application.
The CLI generates the implementation during build and debug preparation.

## Run, build and debug

| Command | Behavior |
| --- | --- |
| GBL: Run Application | Runs the selected application's annotated routes in a task terminal |
| GBL: Debug Application | Starts a real Go/Delve session with generated routes and breakpoint support |
| GBL: Run Tests | Runs `gbl test ./...` in a task terminal |
| GBL: Build Application | Builds `app` (`app.exe` on Windows) in the application directory |
| GBL: Check Annotations | Checks saved route declarations and publishes source diagnostics |

The Go editor's run menu offers **Run Application**, **Debug Application** and
**Run Tests**. In the **Run and Debug** picker, a project named `goDemo` offers
**gbl Run goDemo**, **gbl Debug goDemo** and **gbl Test goDemo**. The Test
configuration targets the selected package. Use **GBL: Run Tests** to run
`./...` across the application. The Testing view discovers packages with
`*_test.go` files on activation.

For a plain Go folder the dynamic picker offers standard Go run, debug and
test entries. The Go extension handles these without GBL flags or CLI setup.
A saved GBL entry falls back to Go if its program no longer uses the framework.
No launch.json is required. Existing launch files remain unchanged.

The extension discovers main packages beneath the workspace's module directory,
including applications under `cmd/`. It prefers the application containing the
active file and asks you to choose when several applications remain. Set
`gbl.applicationDirectory` to a main package path relative to the workspace folder
when explicit selection is needed, including an application in a nested module.
Set `gbl.buildTags` to an array of tags used for route checking, discovery,
application commands, tests and debugging.

## Test Explorer

Open VS Code's Testing view and use the **GBL** tree and its **Run** or **Debug**
profiles. The tree lists test packages and ordinary `Test` functions; files are
parsed lazily without running tests during discovery. `TestMain`, benchmarks and
fuzz targets are not individual tree entries. Runtime subtests appear as children
after execution.

Run a project, package, individual test or discovered subtest. Runs use the
standalone CLI with `-json` and exact test selectors, report pass/fail/skip and
output, and support cancellation. Build errors are reported separately from test
failures. Selecting a parent and its child does not execute the same test twice.
When excluding a subtest, only known remaining leaf tests are selected; run the
parent first to discover its subtests.

Debug starts a real Go test debugging session, preserving the selected test
filter and supplying generated routes. Debug completion is marked skipped rather
than passed: debugger termination alone does not establish a test verdict. Normal
Run profiles provide test verdicts. CLI test registration is injected as test
source; do not assume debug-test launches have identical coverage exclusions.

GBL saves files before explicit run/debug/test operations. Native `go run`,
`go test`, and the Go extension's own test commands are not intercepted; use GBL
commands or GBL Testing profiles for annotation-aware execution.

## Route diagnostics

Route checks run after saved Go-file changes and after module/configuration
changes. **GBL: Check Annotations** triggers an explicit check. Checks invoke the
standalone CLI's `test-source` command without starting the server. It checks
annotation syntax, placement, package prefixes, basic path format and
handler references. It flags variadic handlers and multiple results.
A duplicate `@Group` can link to the first declaration.
GBL checks full path syntax, route conflicts, handler types and binding when
the application starts. A successful annotation check only covers discovery.

The extension groups rapid save notifications into one refresh. Checks use
the files on disk. Diagnostics are cleared when their inputs change.
The CLI stops at its first discovery error, so fix that error to
see subsequent ones. Non-source failures appear in the GBL Output channel.

## Standalone CLI

In a trusted workspace with a GBL application, the extension searches PATH,
`GOBIN` and Go workspace bin directories. It reads Go build metadata to
identify the executable. If the CLI is missing, it runs

```sh
go install github.com/gblgo/cli/cmd/gbl@latest
```

This can replace the previous GBL launcher at the Go install destination.
An unrelated executable or link there blocks installation. Resolve the conflict
or choose another `GOBIN` and reopen the workspace.

When the extension first verifies an existing or newly installed CLI, it
automatically adds the directory containing `gbl` to your user PATH if missing.
It reuses the verified executable on subsequent runs without reinstalling it.
On Windows it updates the user environment. On macOS and
Linux it updates your shell profile (Bash, Zsh, Fish or a sh login profile).
Restart your terminal or VS Code for integrated terminals, then run `gbl -v`.

If the update fails, the extension shows a warning and continues using the
absolute executable path. It leaves module dependencies unchanged and never
runs `gbl init`.

Without this extension, `gbl init --vscode` prepares configuration files and
adapters for the Go extension's own test and debug actions.

## Development

Use pnpm 12.16.1, as declared in `packageManager`. Install the locked development
dependencies with `pnpm install --frozen-lockfile`, then run `pnpm run compile`.
Use `pnpm run watch` during development. Launch VS Code with
`code --extensionDevelopmentPath=<absolute-plugin-directory> <application-directory>`
to use the extension in an Extension Development Host.

## GitHub Actions publishing

The `publish.yml` workflow uses Node.js 24 and the pnpm version declared in
`packageManager`. Manual runs only build a downloadable VSIX artifact. Publishing
an official, non-prerelease GitHub Release also publishes that same artifact to
the VS Code Marketplace. Release tags must be `v<package.json version>`.

Before publishing, configure a Trusted Publishing policy for Marketplace publisher
`gbl-vscode`: select the GitHub owner and repository hosting this workflow, set the
workflow filename to `publish.yml`, and leave the environment empty. No Marketplace
PAT is needed. Draft releases, prereleases, commits and tag pushes do not publish
the extension.

## License

MIT
