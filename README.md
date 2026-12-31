# Vi-Lite for Mardo (`mardo.vi-lite`)

Lightweight Vi modal editing for Mardo inspired by Sublime Text's Vintage mode: small, bounded, predictable, and native with **0 WebKit**. It is **Vi-Lite**, not a full Vim clone.

- **Insert mode stays 100% native AppKit:** IME, dead keys, keyboard layouts, and macOS text behavior pass straight through.
- **`⌘` shortcuts stay Mac-native:** `⌘S` saves explicitly, `⌘C`/`⌘V` use the macOS clipboard, `⌘Z`/`⇧⌘Z` undo/redo, and `⌘W`/`⌘Q`/`⌘,` are never intercepted.
- **Instant escape hatches:** Press **`⌘.`** anytime to pause/reclaim taken keys, run **`Toggle Vi-Lite Mode`** from the Command Palette (`⇧⌘K`), or enable **Start in Insert mode** in **Settings (`⌘,`) -> Plugins -> Vi-Lite**.

![Vi-Lite modal editing in Mardo showing the translucent native Normal-mode block caret and bottom-left NORMAL indicator with zero WebKit](screenshots/preview.png)

## Install (requires Mardo 1.2.8+)

**One-click in Mardo (no Terminal needed):**

Open [mardo.app/plugins](https://mardo.app/plugins/) or **Mardo -> Settings (`⌘,`) -> Plugins** and install **Vi-Lite** directly from the official catalog.

**Or via Terminal** (requires **Mardo -> Use Mardo from Terminal...** installed):

```sh
mardo plugin install mardo.vi-lite
```

**Or from GitHub Releases:** download [`mardo.vi-lite-0.9.4.zip`](https://github.com/mardo-plugins/vi-lite/releases/download/v0.9.4/mardo.vi-lite-0.9.4.zip) from [Releases](https://github.com/mardo-plugins/vi-lite/releases) and choose it in **Mardo -> Settings (`⌘,`) -> Plugins -> Install...**.

## What's supported

- **Modes & native cursor:** Normal (translucent single-character block caret), Insert (bar), Visual (`v`, underline), Visual Line (`V`, underline), plus bottom-left mono mode indicator with hover hints.
- **Cancel everywhere:** `Escape`, `Ctrl-[`, and `Ctrl-C` all exit Insert, exit Visual, cancel pending operators/counts, and dismiss `/` `?` `:` prompts.
- **Motions:**
  - `h j k l`, arrows, `space`, `backspace`, `enter`, `+`, `-` (with sticky vertical column across blank/short lines; `j`/`k` move by wrapped display lines when **Move j/k by wrapped display lines** is enabled, while line operators like `dd`/`dj` and Visual-Line `Vj` stay on logical source lines)
  - `gj gk g0 g^ g$` (explicit wrapped visual-line motions)
  - `w b e W B E ge gE` (full Unicode word support)
  - `0 ^ $ g_` (`home` / `end`)
  - `gg`, `G`, `<n>G`, `<n>gg`, `:<line>` (absolute jumps such as `50000G` work beyond the 10,000 repeat limit)
  - `f t F T ; ,`
  - `%` (matching `()`, `[]`, `{}`), `<n>%` (percentage through the file), `{ }`, `H M L`
  - `Ctrl-D` / `Ctrl-U` (half page), `Ctrl-F` / `Ctrl-B` (full page), `zz` / `zt` / `zb` (center / top / bottom)
  - `/`, `?`, `n`, `N` (smartcase regex search, with `Ctrl-W` and `Ctrl-U` prompt editing), `*`, `#` (word under cursor)
- **Operators & editing:**
  - `d c y > <` with motions, text objects, counts, and doubled line forms (`dd cc yy >> <<`)
  - `i a I A o O` (preserves indentation on `o`/`O`; supports counted inserts like `3i-<Esc>` and `3o-<Esc>`)
  - `x X D C Y s S r ~ J p P u Ctrl-R` (including counted `2S`, `2D`, `2C`)
  - **Dot repeat (`.`)** repeats operators, changes with Insert text (across Backspace/IME/paste), counted inserts, `>>`/`<<`, and Visual edits. `<count>.` overrides a Normal change count (`dw` → `3.`, `2dd` → `3.`). Visual repeats preserve the selected width or the original line span and ending column.
- **Text objects** include `iw aw iW aW`, quotes (`"` `'` `` ` `` with forward-seeking and escaped-quote handling), pairs (`() [] {} <> b B` with forward-seeking and nested counts like `2ci(`), sentences (`is as`), paragraphs (`ip ap`) and nested tags (`it at`).
- **Visual mode (`v` / `V` / `gv`):** motions, text objects, `o` (swap anchor), `d x c s y p P > < ~ u U J`. Drag-selecting with the mouse enters Visual mode on that selection; clicking returns cleanly to Normal mode.
- **Session registers (`"`):** unnamed `""`, yank `"0`, black-hole `"_`, named `"a` to `"z` (and append `"A` to `"Z`), shared across editors in the same Mardo session.
- **View (read-only) mode:** Navigation, search, and yanking work normally; mutating commands refuse cleanly with a reminder to press `⌘E`.
- **Rendered Edit & wrapped display-line navigation:** `gj`/`gk`/`g0`/`g^`/`g$`, visual `j`/`k`, table column navigation (`w`/`b`/`$`/`0`/`I`/`A`), and concealed-syntax editing (`x`/`X`/`r`/`~`/`s`/`p`/`ciw`/`cw` on bold, italic, code spans, links, and images without breaking Markdown) are powered by Mardo's native `doc.visualOffset` API while Source Code mode stays 100% literal.

### Case, Ex and the clipboard

Use `gUiw` to capitalize a word, `guap` to lowercase a paragraph, or `2gUU` for two lines. Counts and dot repeat work with case operators. Select lines with `V` and press `:` to prefill their range.

- `:s/a/b/g` replaces all literal matches on one line. Use `:%s#old/new#new/path#gi` for the document. The final delimiter is required. Omit `g` for one replacement per line. Use `&` for matched text, `\&` for a literal ampersand.
- Start the pattern with `\v` to enable regular expressions. For example, `:%s/\v^([a-z]+)(\d+)$/\2-\1/g` turns `abc42` into `42-abc`. Use `\1` through `\9` in the replacement.
- Search and regex substitutions support Unicode characters, classes, anchors, captures and repetition of single characters or classes. Repeated patterns run line by line with a work limit of 8 million pattern steps. Alternation is available at the top level in fixed patterns. Quantified groups, lookarounds and pattern backreferences are unsupported. Ex refuses edits over 50,000 matches. Use `Ctrl-U` to clear an overlong prompt (512 UTF-16 units).
- Searches use logical lines up to 262,144 UTF-16 units and retain up to 100,000 cursor positions per revision. `n` and `N` step over combined accents, flags and joined emoji as a unit. The same rule applies to character motions, replacement and deletion.
- `:sort` sorts the whole buffer. Try `:2,6sort! iu` for descending case-insensitive unique lines, or `:sort n` for numbers. `:d` deletes a line, `:%d` deletes the contents, and `:line 12` jumps to line 12. Ranges accept line numbers, `.` and `$`. Each Ex edit supports up to 20,000 lines and 262,144 UTF-16 units.
- `"+yiw` copies a word and `"*p` pastes from the Mac clipboard. Both names use the same plain-text clipboard. Only explicit register operations (including repeats) access it. A trailing newline makes a paste linewise. A pending paste cancels if the target changes.

## Intentionally not supported

- **No macros (`q` / `@`)**
- **No Ex splits, buffers, `:w` or `:q`.** Mardo owns windows/files and explicit `⌘S` save (`:<line>` works; `:w`/`:q` show a reminder).
- **No marks (`m` / `'`), Visual Block (`Ctrl-V`), or `.vimrc` remapping engine.**

## Local tests

Run `node test/run.mjs` and each `test/*.test.mjs` file from this folder. Use `jsc --watchdog=5000 -m` in place of `node` for Apple JavaScriptCore. Prefix the test paths with `vi-lite/` from the repository root.

The edge suite replays 349 fixtures recorded with Vim 9.1, checks every named register and executes 5,000 mixed commands on 10,000 lines. It needs no Vim installation. Word operators leave text untouched if the target runs beyond the 20,000 UTF-16 units of local context on either side of the cursor.

## Acknowledgments

Wrapped display-line motions (`gj`/`gk`/`g0`/`g^`/`g$`, visual `j`/`k`) and Rendered Edit concealed-syntax / table navigation were inspired by [efun's fork (`rendered-edit-hidden-syntax`)](https://github.com/efunn/vi-lite/tree/rendered-edit-hidden-syntax) and detailed issue reports, which also surfaced the underlying Mardo fixes and `doc.visualOffset` API.

## Feedback

Please open an issue on this repository with any muscle-memory bug or edge case you hit while editing real Markdown.

## License

MIT, Copyright (c) Floof Logic.
