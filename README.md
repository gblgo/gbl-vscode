# GBL - Grand Blue Lore VS Code Extension

VS Code integration for annotation-based GBL applications. The extension uses
GBL from the application's Go module, including indirect dependencies and local
replacements. It does not install a separate CLI or select `@latest`.

## Requirements

- Go 1.27 or later and VS Code 1.85 or later
- The Go extension (`golang.Go`), declared as a required extension dependency
- Delve for debugging; install it using the Go extension's tool installation UI
- A trusted workspace containing an application main package and a Go module
  that selects GBL

GBL requires the Go extension to activate. Both extensions are disabled in
Restricted Mode. Open a trusted workspace to use GBL commands and completions.

## Annotation editing

In a Go line comment above a handler:

- Type `// @` to open a dropdown with `Get`, `Post`, `Put`, `Patch`, `Delete`,
  `Head` and `Options`. No type is inserted until you choose one.
- Continue typing to narrow the choices: `@P` still offers `Post`, `Put` and
  `Patch`; `@Po` has only one match and completes `Post`; `@G` completes `Get`.
- Selecting or completing a type inserts its path argument with an editable
  `/path` placeholder. Existing arguments are preserved when completing a name.
- Above `func main()`, the candidate is `Scan`; above the package declaration,
  it is `Group`. Test files, strings and block comments do not offer directives.
- Undo, redo and deletion do not automatically insert a directive.

Supported directives and their quoted arguments are highlighted inside line
comments with theme-aware editor decorations, even when Go semantic highlighting
classifies them as comments. Other Go semantic highlighting remains unchanged.
Full handler snippets use `gblGet`, `gblPost`, `gblPut`, `gblPatch`,
`gblDelete`, `gblHead` and `gblOptions`; metadata snippets use `gblScan` and
`gblGroup`. These prefixes do not conflict with the annotation dropdown.

## Run, build and debug

| Command | Behavior |
| --- | --- |
| GBL: Initialize or Update Launcher | Installs or updates only the shared global command |
| GBL: Run Application | Runs the selected application's annotated routes in a task terminal |
| GBL: Debug Application | Starts a real Go/Delve session with generated routes and breakpoint support |
| GBL: Run Tests | Runs `gbl test ./...` in a task terminal |
| GBL: Build Application | Builds `app` (`app.exe` on Windows) in the application directory |
| GBL: Check Routes | Checks saved route declarations and publishes source diagnostics |

The Run and Debug buttons are available in Go editors. GBL also supplies dynamic
Go debug configurations named **GBL** and **GBL Tests** in Run and Debug; no
`launch.json` or pre-launch task is required. Other Go debug configurations remain
unchanged. Debug preparation uses the chosen program directory, environment and
build flags; generated source stays outside the application checkout.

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
project's CLI with `-json` and exact test selectors, report pass/fail/skip and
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
changes. **GBL: Check Routes** triggers an explicit check. Checks invoke the
project CLI's `test-source` discovery path, without starting the server or running
tests. Duplicate routes include the first declaration as related information;
annotation and scan errors retain their source locations. Package prefixes,
parameter-path equivalence, build constraints and `@Scan` use the CLI's rules.

The extension groups rapid save notifications into one refresh. Checks use
the files on disk. Diagnostics are cleared when their inputs change.
The CLI stops at its first discovery error, so fix that error to
see subsequent ones. Non-source failures appear in the GBL Output channel.

## Launcher initialization and updates

Detection checks readiness without installing anything. Before Run, Debug, Test
or Build, the extension invokes the project's CLI directly:

```sh
go run github.com/gblgo/gbl/cmd/gbl check-launcher
```

If the launcher needs an update, the extension checks the project CLI's help
for `--goland`. This identifies the CLI version that separates GoLand setup
from launcher installation. It then runs the following command.

```sh
go run github.com/gblgo/gbl/cmd/gbl init
```

This installs the shared global command and updates the user PATH when necessary.
It creates no `.vscode/` or `.run/` configurations and installs no configuration-
based IDE adapters. Concurrent operations within one application share launcher
initialization. A Test Explorer run checks the launcher once per application
across all selected packages. The status bar shows launcher readiness.

If an older project CLI would also create GoLand files, the extension skips
automatic installation. The project CLI remains available for run, build, test
and debug. Update the project's GBL dependency to enable launcher installation
through the extension.

Plugin operations use the project's CLI directly, so they work even before the
VS Code process picks up a new PATH. Restart VS Code or external terminals after
a PATH change to use the global `gbl` shortcut there. Untrusted workspaces do not
execute GBL processes or debugging.

Versions come from Go module/build information. Versioned replacements use their
actual release; local replacements use `(devel)`. Same-version source edits do
not trigger a launcher rebuild. Unrelated executables and symbolic links are
refused rather than replaced. Terminal users can initialize manually with the
same `init` command, or use `init --vscode` for configuration-based
integration without this extension.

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
