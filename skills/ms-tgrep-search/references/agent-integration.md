# OpenCode Plugin

Read this when the agent is OpenCode and the workspace is large enough for an
index to pay off. The plugin in `plugins/opencode/` is one file with no
dependencies. It does four things:

- Gate: it is active only in workspaces where an index helps and registers
  nothing elsewhere.
- Skill: it registers this skill, so OpenCode offers it to the model there. It
  reads `name` and `description` from the `SKILL.md` frontmatter, so both must
  stay on one line each.
- Tool: it adds `tgrep_search`, a typed search tool that runs `tgrep` with the
  flags this skill recommends.
- Auto index: on the first search it starts one `tgrep serve` for the
  workspace, which builds a missing index itself.

It uses the OpenCode V2 plugin API and was tested on OpenCode 2.4.5 with tgrep
1.3.0. Loading, the switch from scan to index and shutdown were tested again on
OpenCode 2.6.7 with tgrep 1.3.3, both times on macOS arm64. Other versions may
behave differently.

## Install

Add the plugin to `~/.config/opencode/opencode.json`, or to the
`opencode.json` of one project, and replace the path with the absolute path of
this repository.

```json
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": [
    {
      "package": "ms-tgrep-search@latest",
      "options": { "minFiles": 10000 }
    }
  ]
}
```

Install tgrep 1.3.0 or newer first (`brew install tgrep`); 1.3.1 or newer is
better. On 1.3.0, one file name the index cannot represent (not UTF-8, or
containing a backslash) keeps the server from reconciling, so every search in
that workspace stays a scan.

Register the skill through the plugin only. A second copy under a skills
directory gives OpenCode two sources for one skill ID, and it chooses between
them by its own precedence rules. OpenCode watches only its config directories,
so restart it after editing `index.js` or `SKILL.md`.

A copy of this skill under `~/.agents/skills/` or `~/.claude/skills/`, for
example an older `tgrep-search`, is advertised in every workspace whatever the
gate decides, and it may describe an older tgrep. Remove it where the gate
should decide.

## Options

| Option | Default | Effect |
| --- | --- | --- |
| `enabled` | `true` | Turns the plugin off without removing it. |
| `minFiles` | `10000` | Smallest file count that opens the gate, a whole number. `0` skips the count and always opens it. |
| `server` | `true` | Starts and supervises `tgrep serve`. `false` makes every search a scan. |
| `idleMinutes` | `30` | Stops the server after this long without a search, up to 10080 (one week). `0` keeps it running. Fractions are allowed. |
| `maxMemoryMB` | `1024` | `--max-memory` for the server, a whole number from 64. |
| `maxCpu` | `25` | `--max-cpu` for the server, a whole percentage from 1 to 100. |
| `timeoutSeconds` | `30` | Time limit for one search, 1 to 3600. |
| `cacheDir` | `$XDG_CACHE_HOME/ms-tgrep-search`, else `~/.cache/ms-tgrep-search` | Where the indexes live. |
| `binary` | search | Absolute path of the `tgrep` executable. |

A value of the wrong type or outside its range is ignored, with a log line.

## When it is active

The plugin checks these in order and stops at the first that fails:

1. `enabled` is not `false`.
2. A `tgrep` executable exists: the `binary` option, otherwise `PATH`, then
   `/opt/homebrew/bin`, `/usr/local/bin` and `~/.cargo/bin`.
3. `tgrep --version` reports 1.3.0 or newer.
4. The workspace is not the home directory, one of its parents, or a mount
   point.
5. `tgrep count-files .` finds at least `minFiles` files. The count gets 1.5
   seconds, and a tree that takes longer counts as large.

When a check fails the plugin registers nothing. Either outcome logs one line
to the standard error of the OpenCode server process:
`ms-tgrep-search: active in <root> (...)` or
`ms-tgrep-search: not active in <root>: <reason>`. The workspace is the
directory OpenCode opened for the session, so a session in a subdirectory or a
linked worktree is gated and indexed on its own.

## The tool

`tgrep_search` takes `pattern` and these optional fields. It accepts no other
flags.

| Field | Effect |
| --- | --- |
| `pattern` | Regular expression on one line, up to 1000 characters. |
| `paths` | Up to 20 files or directories relative to the workspace root. Default: the whole workspace. |
| `fixed` | `-F`: treat `pattern` as literal text. |
| `caseMode` | `smart` (`-S`), `sensitive` (`-s`) or `insensitive` (`-i`). |
| `word` | `-w`. |
| `hidden` | `--hidden`: also search dot files and dot directories. |
| `glob` | Up to 10 `--glob` filters. A leading `!` excludes. |
| `type` | `--type`, such as `rust` or `py`. |
| `context` | `--context`, 0 to 10 lines. |
| `output` | `lines` (default), `files` (`-l`) or `count` (`-c`). |
| `maxPerFile` | `--max-count`: 1 to 1000 matching lines per file. |
| `fresh` | `--no-index`: scan the current files. |

Every call adds `-n -H`, so match rows read `path:line:text` and context rows
read `path-line-text`. Without them tgrep drops line numbers when its output is
not a terminal, and the file name when one file is named. The pattern goes in as `--regexp=<pattern>` and the
paths follow `--`, so a pattern such as `--help` stays a pattern and a folder
named `index` is searched instead of run as a subcommand. Paths must stay
inside the workspace, symlinks included. A path that leaves it, or does not
exist, is rejected before anything runs.

The result is the rows followed by these lines, in this order:

- `[truncated: ...]` when the output reached the 50 KiB limit.
- `[stderr]` and the last 4096 characters of stderr, when there is any.
- `[mode: indexed]`, or `[mode: scan - <reason>]` with the reason
  `index warming up`, `fresh requested` or `server off`.
- One closing line: `[exit 0]`, `[exit 1: no matches]`, `[exit 2: error]`,
  `[stopped: output limit]`, `[stopped: timed out after 30s]` or
  `[stopped: signal]`.

Rows longer than 500 characters are clipped and end in ` ...[+N chars]`. A
search stops after `timeoutSeconds`, and a workspace runs at most four at a
time. Invalid input, a rejected path, a tgrep that fails to start and an abort
raise a tool error. Every other outcome comes back as a result.

## The server

With `server: true` the first search starts
`tgrep serve --index-path <cacheDir>/<key>/index --max-memory <maxMemoryMB> --max-cpu <maxCpu> <workspace>`
and does not wait for it. `<key>` is the first 16 hex characters of the SHA-256
of the workspace path and the tgrep version, so a new tgrep version starts a
new index. The plugin creates these directories with mode 0700. If the cache
directory cannot be created, is a symlink or belongs to another user, the
server stays off and every search scans. The server log is
`<cacheDir>/<key>/serve.log`.

- Scan until ready. Searches run with `--no-index` (`mode: scan - index
  warming up`) until `tgrep status` shows a live server that has finished
  indexing and its startup reconcile. A restarted server answers from its
  previous on-disk index before the reconcile ends, and that index misses
  files changed while the server was down.
- Freshness. Once indexed, the server picks up file changes within a few
  seconds. Pass `fresh: true` when a result must reflect the files right now,
  such as confirming that a name is gone after an edit.
- Idle stop. After `idleMinutes` without a search the plugin stops the server
  it started. The next search starts it again and reuses the index on disk.
- Shared index. A server that exits with code 2 right after it starts found
  the storage lock held. If `tgrep status` shows a live server, the plugin
  uses it and never signals it. That covers a second OpenCode process on the
  same workspace and a server left behind by a killed one. If that server
  later goes away, the plugin starts its own and scans until it has caught up.
  When no live server answers, the exit counts as a failure.
- Failures. After an unexpected exit the plugin restarts the server on a later
  search, at least five seconds on. Three exits within ten minutes, or a start
  that fails outright (for example because the cache directory was deleted
  while OpenCode was running), turn the server off until the plugin reloads.
  Searches keep working as scans, and the log says why.
- Shutdown. When the plugin unloads (a config reload or OpenCode exiting), it
  aborts running searches, sends the server it started SIGTERM, waits up to
  five seconds and then sends SIGKILL. A crash or SIGKILL of OpenCode itself
  leaves the server running. The next session adopts it, or you can find its
  PID with `tgrep status --index-path <cacheDir>/<key>/index <workspace>` and
  stop it.
- Disk. Nothing prunes the cache. Delete the cache directory
  (`~/.cache/ms-tgrep-search` by default) while OpenCode is closed.

## Limits

- Indexed results can lag edits by a few seconds. Use `fresh: true` for an
  exact post-edit check or an absence claim.
- Ignored files are skipped, and so are dot files unless `hidden` is set.
- The tool has no multiline, encoding, binary-file or ignore-file options. Run
  `tgrep` in the shell for those, as described in
  [advanced-search.md](advanced-search.md).

## Security

`tgrep serve` listens on 127.0.0.1 on a random port and does not authenticate
clients, so any local process can search the indexed workspace through it. The
protocol is JSON-RPC over newline-delimited TCP. A probe with `nc` showed that
the server skips lines it cannot parse and then answers a valid request that
follows HTTP-style headers. That was not tried from a browser, so whether a web
page can reach the port is not established. Running `tgrep serve` by hand has
the same exposure. Set `server: false` to avoid it: searches then scan and
nothing listens. The index files sit in 0700 directories.

## Upstream

tgrep's `install-agent.sh` installs agent hooks for Codex and pi, not for
OpenCode (see the
[v1.3.3 README](https://github.com/microsoft/tgrep/blob/v1.3.3/README.md)).
This plugin is the OpenCode integration.