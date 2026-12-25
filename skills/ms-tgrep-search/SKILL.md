---
name: ms-tgrep-search
description: Search a local source tree efficiently with the tgrep trigram index. Use for repeated, focused codebase discovery and symbol or contract searches; not for editing or Internet research.
license: MIT
metadata:
  compatibility: Codex, Claude Code, OpenCode, Grok Build, and terminal-capable agents
  tested_tgrep_version: 1.3.4
---

# tgrep Search

`tgrep` is a ripgrep-compatible regex search with an optional trigram index and
local server. It is valuable for repeated discovery in large trees; a single
small-tree query generally does not justify setup. This guidance uses ordinary
shell commands and is portable across Codex, Claude Code, OpenCode, and other
terminal-capable agents.

Search output is discovery evidence, not proof that a behavior is reachable,
safe, or correct. Inspect the owning code and tests before acting on it.

## Choose the lightest useful mode

| Situation | Use | Why |
| --- | --- | --- |
| One query or a small tree | Already-available `tgrep --no-index -- ...` | Avoid setup cost. |
| Several queries in one task | `tgrep index ...`, then indexed searches | One bounded index amortizes repeated discovery. |
| Long-lived terminal session with many edits and a runtime that can supervise one background process | One supervised `tgrep serve ...`, which builds a missing index itself (auto-index) | A single-root server needs no separate `index` step, maintains a live overlay, and answers multiple clients. |
| Many linked worktrees with repeated searches | Consider opt-in managed v2; read [shared worktree guidance](references/shared-worktrees.md) first | Sharing can reduce duplicate storage/build work, but adds lifecycle cost. |
| Exact post-edit or exhaustive absence check | `tgrep --no-index -- ...` | Read the current filesystem rather than a possibly stale snapshot. |

Do not start a persistent server for a short task or a non-persistent agent
runtime. A personal or non-coding agent can use the same modes over an
explicitly authorized text workspace; repository-specific ignore-file advice
applies only to repositories.

## Availability and boundaries

For a small or one-off search, use an already-available `tgrep --no-index`,
which scans the current filesystem without setup; it supports `--hidden`. Do not
install `tgrep`, build an index, or start a server merely to perform that
search. Install it only when the user explicitly requests installation or when
repeated discovery justifies setup and normal authorization permits it.

1. If indexed mode is selected and `tgrep` availability is unknown, check
   `tgrep --version` or `tgrep --help`. If installation is explicitly
   requested or justified by repeated discovery, use only the current
   installation instructions in the official
   [microsoft/tgrep repository](https://github.com/microsoft/tgrep): `brew
   install tgrep`, `cargo install --path tgrep-cli --locked` from an official
   checkout (Rust 1.88 or later), or a platform-appropriate official GitHub
   Release. Verify `tgrep --help` afterwards. Do not substitute a similarly
   named package or an unverified binary. Respect the agent's normal
   installation and approval boundary. This guidance is checked against tgrep
   1.3.4; inspect the installed version/help before using newer modes. Keep an
   existing package-manager installation under that manager rather than
   overwriting its executable.
2. Index only the assigned workspace or another explicitly approved root. An
   index records paths and searchable content-derived data: do not index a home
   directory, credential store, private logs, or unrelated data for convenience,
   and do not upload or share the index as a task artifact.
3. Select storage without creating unrelated repository changes:
   - Reuse an existing chosen directory. Upstream defaults to `.tgrep/`;
     `.tgrep-index/` below is an explicit custom path, not the default. Do not
     rename or duplicate an existing index merely to match these examples.
     When repository hygiene changes are authorized, ignore the chosen path
     in `.gitignore` and an existing `.dockerignore` so it is not published or
     sent to Docker builds.
   - From 1.3.4, `index` and `serve` exit `2` when an index file is a symlink
     or the index directory is reached through a symlink inside the repository:
     pass the real directory to `--index-path`. They also refuse to overwrite a
     hard-linked index file, as in a checkout copied with `cp -al`: delete the
     copy's own index directory and rebuild it.
   - For read-only work, personal-agent tasks, or tasks without authorization to
     edit ignore files, use an agent-private temporary directory through
     `--index-path`. Do not modify repository configuration merely to search.
   - Reuse an existing chosen index. Do not rebuild it until a query needs
     freshness. One process should own index rebuilds; concurrent readers may
     use a completed index or a supervised server. Ordinary `index` and `serve`
     take the same exclusive storage lock: stop that server before rebuilding
     its directory with `index`; do not race writers or point independent
     worktree servers at one shared index path.
4. If the agent exposes `tgrep` through a structured tool rather than a shell,
   constrain the root to the approved workspace, allow only search flags, and
   return stdout, stderr, and exit code together. Treat exit code `1` as an
   empty result, not a tool failure.

## Efficient workflow

### Build once, query many

When several searches are expected, build one bounded-memory snapshot from the
selected root:

```bash
tgrep index --index-path .tgrep-index .
tgrep --index-path .tgrep-index -n -S -C 2 -- 'parse_config' src tests
```

The default `external` strategy bounds the posting buffer, not total process
memory. In very large trees, consider `--index-buffer 16` (MiB) to lower that
buffer; do not choose the all-in-RAM `memory` strategy without a specific reason.
These builder flags apply to `index`, not `serve`. Exclude directories only when
they are genuinely outside the assigned scope.

For a long-lived coding session with many edits and searches, a supervised server
can keep the index warm and serve multiple clients. It is also the auto-index
path: with no index at the chosen path it builds one in the background (resuming
an incomplete build), so no separate `index` step is needed:

```bash
tgrep serve --index-path .tgrep-index .
tgrep status --index-path .tgrep-index .
```

Start a server only when the environment can keep and later stop a background
process. Record its PID and end only that process when the task is over: there
is no `stop` subcommand, and the index directory stays behind as a snapshot.
Send its stderr to a file, not to a pipe. If the reader of that pipe exits, an
ordinary server stays up but stops following edits and ignores `SIGTERM`, and
searches answer from the old index with only a notice on stderr.
Searches that pass the same `--index-path` find the running server on their own
(`--stats` reports `via server`). A cold or incomplete ordinary server falls
back to filesystem scans until complete indexed coverage is available; do not
interpret setup as a reason to retry an empty result indefinitely. `status`
exposes indexing and hidden coverage. Completion is not a freshness guarantee:
an existing server can serve its prior index while reconciling edits. If
background processes are unreliable, use the on-disk index and rebuild it after
relevant edits.

The server listens on `127.0.0.1` at a random port. From 1.3.4 it answers only
clients that send the credential in `serve.json`, an owner-only file in the
index directory that is new on every start. `tgrep` sends it automatically;
never print, copy, commit or share that file. Startup fails if the file cannot
be made private. The other index files follow the process umask (mode 0644 in a
0755 directory by default), so on a shared host still keep `--index-path` under
a private parent directory.

A server older than 1.3.4 answers any local process, and upgrading the binary
does not replace a server that is already running. Stop it and start it again
with the new binary. Until then a 1.3.4 client ignores it, warns `ignoring
incompatible or unsafe serve.json` on stderr and answers from the on-disk index,
so a recent edit can come back as "no match" with exit `1`. `tgrep status` then
says `Server: not running` although the old process still holds the storage
lock, and `index` and `serve` exit `2`. The `pid` field of `serve.json` names
that process; stop it only if this task owns it, otherwise use `--no-index` and
report it. An older client falls back the same way in front of a 1.3.4 server.
Where upstream's `install-agent.sh` set up the Codex or pi adapter, reinstall the
adapter together with the upgrade, because an older one cannot authenticate.

### Search deliberately

Place flags before `--`, then provide the pattern and an explicit root. This
prevents an accidental subcommand when searching for words such as `index` or
`serve`:

```bash
# Small or one-off search, including hidden files, without index setup.
tgrep --no-index --hidden -n -S --glob '!**/.git/**' -- 'parse_config' src tests

# Literal symbol/value: safest default for user-provided text.
tgrep --index-path .tgrep-index -F -n -C 2 -- 'OCR_REVIEW_PROGRESS' src tests docs

# Broad discovery: identify files first, then inspect the small result set.
tgrep --index-path .tgrep-index -l -t py -- 'render_.*report' .
tgrep --index-path .tgrep-index -g 'src/**' -C 3 -- 'TODO|FIXME' .

# Machine-readable locations for another tool or agent step.
tgrep --index-path .tgrep-index --json -F -- 'public contract' docs
```

- Use `-F` for literal user text, symbols, paths, and values; use regex only
  when needed. Use `-S` for smart case.
- Line numbers print only when stdout is a terminal, and the file name is left
  out when exactly one file is named, so a captured result needs `-n` and a
  directory root to read as `path:line:text`. `--vimgrep` and `--json` carry
  locations regardless.
- For a broad question, use `-l` first, then search matching files with `-C 2`
  or `-C 3`. Narrow with `-t` or `-g` before truncating output with `-m`.
- A glob with a `/` before its end is relative to the current directory, not to
  the searched path: from the workspace root write
  `-g 'src/api/**' -- PATTERN src`. Start the glob with `**/` to match at any
  depth or outside the current directory. Before 1.3.4 it was relative to the
  searched path, so an old command can now match nothing, or stop excluding what
  it excluded, without an error. A `/` only at the end, as in `!build/`, limits
  the glob to directories and still matches at any depth.
- Keep the command's result bounded for the receiving agent: start with a
  narrow root or `-l`, then inspect selected locations. Do not solve broad
  output by silently dropping arbitrary matches.
- When a cap is unavoidable, prefer `--max-results N` to piping into `head`:
  the search ends after the file in which the N-th matching line is found, and
  that file is reported in full, so the output can run well past N lines and
  nothing in it says the search was cut short. Treat it as a sample and narrow
  the query instead of reading it as complete. It cannot be combined with `-l`,
  `--files-without-match`, `-c`, `--count-matches`, `-q` or `--files`. A
  list of files or counts can go through `head`: from 1.3.4 the early close is
  quiet and `tgrep` exits `0`, while older versions report a broken pipe and
  exit `2`.
  `--match-context N` prints each match with up to N characters on either
  side (it implies `-o`), which keeps hits in minified or very long lines
  readable.
- A query that matches tens of thousands of lines can spend more time
  delivering rows than the index saved, so `rg` may finish first. Narrow with a
  literal, `-t` or `-g`, or start with `-l`, rather than searching a very
  common token across the whole tree.
- Use `-q` for a yes/no check, `--files` for an indexed inventory, and
  `--json` or `--vimgrep` for location-aware automation. Preserve stderr and
  the exit code: `0` is a match, `1` is no match, and `2` is an error.
- A read error can accompany partial matches and exit `2`; never convert that
  into success or an exhaustive absence claim. Do not suppress diagnostics to
  manufacture a complete result.
- Use `--stats` to see whether a query is broad enough to merit better scoping
  or an index.

## Freshness and consistency

An on-disk index is a snapshot. After edits, rebuild it before treating an
absence result as exhaustive. A running server improves freshness but applies
filesystem events asynchronously; use `--no-index` for the one search that must
see the exact current filesystem. That intentionally performs a slower full
scan within the selected eligibility, ignore, hidden-file and size rules, not
an atomic snapshot or a search of every byte regardless of policy.

Keep index-membership flags aligned: `--index-path`, `--no-require-git`, and
file-size policy must agree between index, server, and indexed searches;
`--exclude` must agree between index and server. Outside a Git repository, add
`--no-require-git` to index, server, and searches if `.gitignore` rules must be
applied.

- Current indexes include hidden non-ignored files; `--hidden` exposes them in
  indexed content searches and `--files`, but does not disable ignore rules.
  Git metadata directory subtrees remain excluded from ordinary indexing.
- `--no-ignore`, `-u`/`-uu`/`-uuu`, non-auto encoding, `-a`/`--text`,
  `--binary`, `--content-eligibility content`, `--no-index`, and explicit file
  arguments bypass the index. Explicit files also bypass glob/type filters:
  narrow the file list itself when necessary.
- For content searches, `--follow`, `--one-file-system`, `--ignore-file`, and
  `--ignore-file-case-insensitive` need `--no-index` to take effect. `--files`
  walks automatically for these options. A positive glob cannot reinclude
  ignored files in indexed mode; use a scan if those files are in scope.
- Indexes omit non-UTF-8 names and, outside Windows, names containing a
  backslash, with a warning. Use `--no-index` to cover those paths;
  absence in the index does not prove absence from the workspace.
- Before tgrep 1.3.1, one such name anywhere in the tree also stops an ordinary
  server from reconciling: after a restart it misses files changed while it was
  down and reports no match for them. `tgrep status` then shows `Last
  successful reconcile: never`. Upgrade, or use `--no-index` there.

For multi-line and lookaround patterns, files `tgrep` skips by default, types
and globs, counts, and output shaping, read
[advanced search flags](references/advanced-search.md). For other flags and mode
differences, consult the
[official CLI documentation](https://github.com/microsoft/tgrep/blob/v1.3.4/README.md)
rather than assuming complete ripgrep equivalence. Older binaries may reject
the current index format; a downgrade requires rebuilding with the older
binary, preferably in a separate index directory, not deleting shared storage.

## Pre-action review

Before claiming an absence or editing from a result, confirm that:

- the root and index path are the intended workspace;
- the index is complete and fresh enough for the claim, and stderr did not say
  that a server was ignored or unavailable;
- filters, globs and ignore rules did not exclude relevant files; and
- the owning implementation and relevant tests were inspected, not merely a
  matching line.

`tgrep` complements rather than replaces version-control inspection, dependency
tools, security analysis, tests, and domain-specific validation.
