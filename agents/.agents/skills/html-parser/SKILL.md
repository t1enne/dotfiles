---
name: html-parser
description: >-
  Parse and scrape HTML from the command line with htmlq (jq for HTML): CSS
  selectors, XPath, text and attribute extraction, links, tables, and
  specific elements from a file, string, stdin (via /dev/stdin), or URL.
  Use when the user asks to parse HTML, scrape a page, extract links/text/
  attributes/tables from HTML, query HTML with a CSS selector, or mentions
  htmlq, CSS selectors, or "jq for HTML".
license: MIT
compatibility: Requires the htmlq binary on PATH; install with `GOBIN=$HOME/.local/bin go install github.com/avan06/htmlq@latest` (verify with `htmlq --help`).
---

# html-parser (htmlq)

`htmlq` queries HTML with CSS selectors (default) or XPath and prints the
matched nodes' text content — like `querySelector().textContent` /
`querySelectorAll()` in a browser. Prefer `htmlq --help` over guessing flags.

> Upstream note: the original `github.com/mattn/htmlq` repo now returns 404
> (`go install github.com/mattn/htmlq@latest` fails with a git-auth error).
> The maintained fork `github.com/avan06/htmlq` (v1.1.1 at install time,
> built here) is what is installed as `htmlq` on this machine. Its syntax
> differs from mattn's: see Pitfalls.

## Install check

```shell
command -v htmlq          # expect ~/.local/bin/htmlq (already on PATH)
htmlq --help              # no --version flag; version is in the usage line: "htmlq 1.1.1"
```

If missing, install (reproducible, puts the binary in `~/.local/bin`):

```shell
GOBIN=$HOME/.local/bin go install github.com/avan06/htmlq@latest
```

Requires Go with network access to the Go module proxy. It may auto-download
a newer Go toolchain if the module requires one — that is normal.

## Core usage

Source input is **required** — one of `-t` (inline HTML), `-f` (file), `-u` (URL):

```shell
htmlq -t '<div class="x"><a href="/y">hi</a></div>' -q 'div.x a'   # -> hi
htmlq -f page.html -q 'h1'
curl -s https://example.com | htmlq -f /dev/stdin -q 'h1'
```

Query flags:

| Flag | Effect |
|---|---|
| `-q`, `--querys` | Query value (repeatable). CSS selector by default; prefix `C:` for CSS, `X:` for XPath, or pass `-x`/`--XPATH` to make all queries XPath. Multiple `-q` run in order on the same root. |
| `-a`, `--SelectorAll` | Return **all** matches (like `querySelectorAll`). Without it only the **first** match is returned. |
| `-r`, `--ResultAsNode` | Chain queries: each next query runs against the previous result's node. Special values move the cursor: `Parent`, `NextSibling`, `PrevSibling`, `FirstChild`, `LastChild`, `reset`. |
| `--Trim`, `--RemoveNewLine`, `--RemoveConsecutiveWhiteChars` | Clean result text (trim / strip newlines / collapse whitespace). |
| `-H`, `--headers` | Name fields when a query hits a table row / multiple `td`s: `-H '#{0}:name;value'` (0 = first query). Pairs well with `-a` for CSV-ish output. |
| `-v`, `--verbose` | Verbose output. |
| `#lastresult` in a query | Replaced by the previous query's result text; `-l` also prints it. |

Text vs attribute extraction:

- CSS mode returns **text content only** (`textContent`). There is no CSS-mode
  attr syntax in this fork.
- For attributes use XPath mode: `//a/@href`, `//img/@src`.
- Mixed modes in one run: `-q 'C:a' -q 'X://a/@href'`.

## Recipes

Links (all anchors' hrefs):

```shell
htmlq -f page.html -x -a -q '//a/@href'
curl -s https://example.com | htmlq -f /dev/stdin -x -a -q '//a/@href'
```

Link text + count of matches:

```shell
htmlq -f page.html -a -q 'a' | head -n 20
```

Headings / specific elements:

```shell
htmlq -f page.html -q 'h1' --Trim                       # first h1 only
htmlq -f page.html -a -q 'h2, h3' --RemoveNewLine        # all h2/h3
htmlq -f page.html -a -q 'div.article p' --RemoveConsecutiveWhiteChars
htmlq -t '<div class="x"><a href="/y">hi</a></div>' -q 'div.x a'   # -> hi
```

Image sources, form fields, any attribute:

```shell
htmlq -f page.html -x -a -q '//img/@src'
htmlq -f page.html -x -a -q '//input/@name'
```

Tables — cells flatten in document order; use `-H` to label fields:

```shell
htmlq -f page.html -a -q 'table tr'
htmlq -f page.html -a -q 'tbody tr' -H '#{0}:name;value'
```

Chained / relative queries (`-r` cursor moves):

```shell
htmlq -f page.html -r -q 'div.row' -q 'FirstChild' -q 'span.title'
htmlq -f page.html -r -q 'li.active' -q 'Parent' -q 'li'
```

Two queries in one pass (e.g. title + first link):

```shell
htmlq -f page.html -q 'title' -q 'X://a/@href'
```

## Output handling

- Output is plain text, one result per line (plus blank separators between
  separate `-q` queries). Pipe to `head`, `sort -u`, `wc -l`, or a file —
  never dump a whole page's matches into context.
- Always add `--Trim --RemoveNewLine --RemoveConsecutiveWhiteChars` when the
  downstream consumer is a script or an LLM summary; raw `textContent`
  preserves source whitespace.
- For large pages, narrow with the most specific selector first, then `-a`.

## Pitfalls

- **Stdin is not read directly.** `curl URL | htmlq -q 'a'` prints usage and
  exits 0 with no result. Use `htmlq -f /dev/stdin`, or `-t "$(curl -s URL)"`,
  or save to a file and use `-f`.
- **First match only by default.** Missing `-a` silently drops all but the
  first match — the most common "why is output short?" cause.
- **No `--version` flag.** `htmlq --version` prints usage. Version (`1.1.1`
  here) is in the first line of `htmlq --help`.
- **CSS mode = text only.** Attribute values need XPath (`-x -q '//a/@href'`).
  Test for attribute presence in CSS with `a[href]` — that still returns text.
- **`-u` (URL source) exists but was unverified** (returned empty against
  example.com here). Prefer `curl -s URL | htmlq -f /dev/stdin -q ...` — the
  curl path is smoke-tested; add curl flags (`-L`, `-A`) as needed.
- **Upstream drift:** docs for mattn's original htmlq (positional selector
  args, stdin pipe style) do **not** apply to this fork. Trust
  `htmlq --help` on this machine.
- Shell hygiene: one command per call, `2>&1` exactly if stderr is needed —
  never `&1` / `&1;`. If a command fails twice identically, stop and report
  the verbatim error instead of retrying.
