# Advanced Search Flags

Read this when the flags in `SKILL.md` do not cover a query: a pattern that
spans lines, a file `tgrep` skipped, ignored or hidden paths, counts, or output
shaping. The examples were run on tgrep 1.3.4 in a scratch tree. The official
[CLI documentation](https://github.com/microsoft/tgrep/blob/v1.3.4/README.md#cli-flags)
owns the full flag list.

`tgrep` rejects a flag it does not implement (exit `2`, `unexpected argument
... found`) instead of ignoring it. Treat that as a real gap and run the query
with `rg`; do not substitute a similar-looking flag.

From 1.3.4 a search flag can be repeated, and the last of several that override
each other wins: `-n -N` prints no line numbers, and `-l --json` prints JSON
while `--json -l` prints names. Older versions reject a second switch or
single-value flag, such as `-n -n`, with exit `2` and let `-l` or `-c` win over
`--json` in any order. `-e`, `-g`, `-t` and `-u` add up in every version.

## Index or scan

On a large tree the cost of a query depends on whether the index still narrows
it. `--stats` shows which path ran: a `Query plan` line means the index chose
the candidate files, `Brute-force` means every file was read.

- Keep the index: `--hidden`, `-U`, `-P`, `--max-filesize`, `-t`/`-T`,
  `-g`/`--iglob`.
- Force a scan: `--no-index`, `-u`/`-uu`/`-uuu`, `--no-ignore`, `-a`/`--text`,
  `--binary`, `-E` other than `auto`, `--content-eligibility content`, and
  naming a single file instead of a directory.

## Patterns

Without `-U` a pattern containing `\n` finds nothing (exit `1`). `-U` keeps the
index; add `--multiline-dotall` when `.` must cross newlines. Lookaround and
backreferences already work without `-P`; `-P` is accepted and keeps the index,
while `--engine default` rejects lookaround with exit `2`.

A pattern that starts with a dash works after `--` or as `--regexp=-foo` in any
version. The separate form `-e -foo` needs 1.3.4, where `-e`, `-f` and `-r` take
the next argument as their value even if it looks like a flag: `-r -n` replaces
each match with `-n`.

```bash
tgrep --index-path .tgrep-index -U -n -- 'struct Config \{\n\s+pub name' src
tgrep --index-path .tgrep-index -n -- 'parse_(?=config)' src
```

## Files skipped by default

| File | Default | To search it |
| --- | --- | --- |
| Binary (NUL in the first 8 KiB) | skipped, exit `1` | `--binary` reports `path: binary file matches ...` without printing bytes; `-a` prints the matching lines, raw bytes included |
| UTF-16 with a byte-order mark | found | nothing to add; `-E utf-16le` scans and decodes every file as UTF-16, so use it only on named files |
| Larger than `--max-filesize` (default 64M) | skipped | raise it or pass `--no-max-filesize`, with the same value on `index`, `serve` and the search |
| `.pdf`, `.doc` and similar extensions | skipped before reading | `--content-eligibility content` decides by content, which scans |

## Types, globs and ignore levels

- `-T` and `-t` apply in order: `-T rust -t rust` searches Rust, while
  `-t rust -T rust` searches nothing. `--type-list` prints the names, and
  `--type-add 'cfg:*.toml' -t cfg` defines one for the run.
- A glob without a `/` matches a name at any depth, and so does one whose only
  `/` is at the end, which limits it to directories. A `/` anywhere else makes
  the glob relative to the current directory, whatever path is searched. From
  the workspace root:

  | Command | 1.3.4 | Before 1.3.4 |
  | --- | --- | --- |
  | `-g 'src/deep/*.rs' -- foo src` | searches `src/deep` | matches nothing |
  | `-g 'deep/*.rs' -- foo src` | matches nothing | searches `src/deep` |
  | `-g '!deep/**' -- foo src` | excludes nothing | excludes `src/deep` |
  | `-g '**/deep/**' -- foo src` | searches `src/deep` | searches `src/deep` |

  `**/` works the same before and after 1.3.4, also for a path outside the
  current directory.
- `-g` is case-sensitive: `-g '*.md'` misses `GUIDE.MD`. Use `--iglob '*.md'`
  or `--glob-case-insensitive`.
- `-u` stops honoring ignore files, `-uu` also searches hidden files, `-uuu`
  also searches binary files, and all three scan. Hidden files that are not
  ignored need only `--hidden`, which keeps the index.

## Counting and listing

- `-c` counts matching lines per file and `--count-matches` counts matches, so
  a line with three hits counts once and three times.
- `--files-without-match` lists files with no match. The index cannot narrow
  it, so every candidate file is read.
- `tgrep count-files DIR` counts the files `tgrep` would search. Hidden, binary
  and oversized files are skipped, so the number can be lower than the index
  holds. The number goes to stdout and the breakdown to stderr. Use it to
  judge whether a tree is big enough to index.

```bash
tgrep count-files .
```

## Output

- `--vimgrep` prints `file:line:col:text`, one row per match. From 1.3.4 it
  obeys the other output flags: `--no-filename`, `-N` and `--no-column` each
  drop a field, `-v` rows have no column, and `-M N` replaces the text of a
  longer line with a note. Leave them out when a tool parses the rows.
- `-0` with `-l` ends each file name with a NUL byte for `xargs -0`.
- `--heading` groups rows under the file name, `--trim` strips leading
  whitespace, and `-o --column -n` prints only the matched text with its line
  and column.
