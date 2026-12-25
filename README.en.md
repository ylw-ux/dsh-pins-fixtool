# Pinned passages · dsh-pins

[中文](README.md) | **English**

![dsh-pins fragment map poster](docs/assets/dsh-pins-hero.jpg)

> Pin selected passages from a conversation into a right-sidebar note wall. Click one to jump back to its source, or type `@` in the composer to quote it into your message. Overlapping selections merge into one passage, and every pin can be laid out as a map grouped by project and tag.

A Web UI plugin for [DeepSeek Harness](https://github.com/deepseek-ai). What gets lost while reading a long reply is *where was I, and which sentences actually mattered* — select, pin, come back. That is the whole of it.

## What's new: 1.4.0 (2026-12-23)

**This release covers two main lines: selection becomes a batch workspace across the whole pin wall (select-all and three batch actions), and the fragment map is rebuilt as two block layers — projects globally, tags when drilled in — with edges hidden until hover or pin.**

### Selection and batch actions

| Change | What it does |
|---|---|
| **Select all per conversation** | Every conversation header in 「全部」 gets a checkbox: one click selects that conversation's visible pins (and enters selection mode), a second click clears it; partially selected shows 「–」; it works while the group is folded |
| **Selection in both list views** | 「本对话」 and 「全部」 both offer 「选择」; the selection bar has select-all / clear-all over the current search + tag filter, a selected count, and a `N 条不在当前视图` note; switching between the two list views keeps the ticks (going to summaries clears them) |
| **Batch tag** | Add one tag to every selected pin: type a new tag or pick an existing one; pins that already have it are skipped and reported; one storage write |
| **Batch quote** | Inserts every selected pin into the current composer in tick order, each with its own origin line; one confirmation, many quote blocks; falls back to the clipboard with a notice when there is no composer |
| **Batch unpin** | Removes every selected pin after a confirmation that lists each source and excerpt; the transcript is untouched; one commit |
| **Confirmation dialogs** | All three batch actions open a confirmation first: which pins, where they come from, excerpts; live add/skip counts for tags, total characters for quotes, an irreversible-action warning for unpin; Esc / backdrop cancel |
| **Fix along the way** | Quoting a single card from another conversation in 「全部」 used to fail because the target conversation was resolved wrongly; it now lands in the current composer like batch quote, with the origin line naming its own conversation |

### Fragment map

| Change | What it does |
|---|---|
| **Project blocks** | Pinned conversations are grouped by the host's Workspaces; without a workspace service the map falls back to `cwd`, with `未分组` and `原会话不在本机` as their own blocks; an empty workspace creates no block |
| **Three-column block grid** | Project blocks run three across while cards inside a block stay two-up; each block starts with 6 conversations (2×3); `还有 N 个对话` reveals the next batch; the current conversation always sorts first; block headers fold; the old silent 40-conversation cap is gone |
| **Larger initial framing** | The auto-fit ceiling moves from 1.05 to 1.3, with block width and type sizes adjusted; on a wide window the map fills more of the width and opens with larger, clearer text |
| **Edges off by default** | Top control `关系线：关 / 块间 / 全部`; lines appear after a ~160ms hover or when a `↔` / block-header badge is pinned, and stay after the pointer leaves; Esc or clicking empty space releases. Unrelated blocks and cards fade |
| **Hidden endpoints** | When the target is behind pagination the line ends on the target block's `还有 N 个对话` tile; when the target block is folded it ends on a header port with the count and names. Clicking the port expands the target and pins the source |
| **Tag blocks** | The drill layer no longer has a centre conversation card. Pins are grouped by tag, most-used first, `未打标签` last. A multi-tag pin has a full copy in every tag block, with a `同源 ×n` badge and linked highlighting; hovering a tag block header shows shared-pin counts between tags |
| **Block colours** | Eight swatches plus neutral grey for `未打标签` / `原会话不在本机`; the same block keeps its color across reloads, adjacent blocks never share one, and colors may repeat. Headers, card strips, badges, ports and hover lines inherit the block color |
| **Whole-block drag** | Drag a block by its header; cards stay put inside it. Dragging shows that block's relations and gently nudges neighbours. On release the block avoids overlap with its actual box, returning to its previous offset when no clear spot is found. Existing offsets re-settle when paging, folding or expanding changes block heights. Offsets, paging and folding stay in memory; no new storage keys |
| **Handfeel and cost** | Hover, pin, block drag, pan and zoom write DOM/SVG and refs directly, with no React re-render; drag and pan run on rAF and base lines redraw only after the gesture; grouping recomputes only when data changes |
| **Reliable hover exit** | Leaving a card, briefly crossing another card, moving to empty space or leaving the map all clear the hover mask; a transient hoverable no longer leaves the old state stuck. `pointermove` / `pointerleave` backstops and fades are quicker |
| **One check command** | `npm run check`: 29 steps / 26 probes (new `test/batch.js` 32 checks, `test/map-blocks.js` 33 checks) |

**Compatibility**: the data format and storage keys are unchanged; backups from 1.3.0 and earlier import directly. The map needs the host's `conversation.view` slot; on older hosts the tab simply does not appear, and nothing else is affected. Project blocks use the host's `workspaces` when available, fall back to `cwd`, and never write a new field.

> Earlier, 1.3.0 turned what you have read into assets (merged pins, the fragment map, summary search); 1.2.0 made your data portable (JSON backup and restore).

## Install

Requires the Harness Web UI (`dsh web`). One command — it also **selects the bundle into your profile** for you:

```bash
# from npm (recommended)
dsh plugin --profile web add dsh-pins

# from GitHub (when you want the latest commit)
dsh plugin --profile web add github:ylw-ux/dsh-pins-fixtool

# from a local directory (development; creates a link dependency, so edits
# apply after a page refresh)
dsh plugin --profile web add D:\path\to\dsh-pins
```

Then **refresh the browser**. If nothing happens, restart `dsh`.

Uninstall:

```bash
dsh plugin --profile web remove dsh-pins
```

Worth knowing:

- **No pnpm build approval.** The package has no `prepare` / `postinstall` script and no build step — plain JavaScript, usable the moment it installs, no "allow build scripts" prompt.
- **It touches nothing outside your profile.** It adds one dependency to the profile's `package.json`, one name to `dsh.profile.bundles`, and its own patch row.
- **Your data stays in your browser.** Passages live in `localStorage`: never uploaded, never synced, no account. Clearing site data deletes all of it. Upgrading does not clear your passages — nor the standalone tags you created but have not used yet.
- A 「固定片段」 entry with a count appears at the foot of the left sidebar (next to Settings); the side panel can also be opened from its tab in the right column.

---

## Usage

### 1. Pin a passage

Select text in the conversation; an action bar appears above the selection:

| Button | What it does |
|---|---|
| **Pin** (固定) | Saves it to the right column and leaves a durable mark on the source text |
| **Tag** (标签) | Opens the tag box; Enter applies the tag to this passage |
| **Pin and quote** (固定并引用) | Pins it and puts the quote into the composer |
| **Quote** (引用) | Only puts the quote into the composer |
| **Copy** (复制) | Only copies the raw text |

- `Alt` + `P`: pin / unpin the current selection (can be turned off in settings)
- **Hover a card**: it expands in place (capped at `min(60cqh, 420px)`) and scrolls internally
- **Click a card's text**: always jumps back to the source, centred on the selected passage
- `#` / `❞` / `⧉` / `✕` on a card: edit tags / quote into the composer / copy the raw text / unpin

> **DSH 0.2.2 ships its own selection toolbar, 「引用文本」 (Quote text).** Both are shown by default: the host's above the selection, this plugin's below it (pin / tag / quote live on the lower one).
> To keep only one, go to **Settings → Pinned passages › Selection toolbar** (on DSH 0.2.x: **Settings → Plugins → Pinned passages**); on DSH 0.3 the same page is also available from **More → Browse more plugins → dsh-pins → Configure** in the left sidebar.

- **Overlapping selections merge**: a selection that intersects a filed passage is merged into it (span and tags are unioned); touching ends stay two passages; a selection contained in an existing one only gets a notice; pinning exactly the same span again unpins it. See section 9

### 2. Marks in the transcript: hover and click

Pinned passages keep a shaded mark. Rest the pointer on one:

| Action | Result |
|---|---|
| Dwell ~0.12s | A bar appears next to the cursor: **取消固定 / 引用 / 标签 / 复制** |
| **Click** (no drag) | The side panel scrolls to its card and pulses it |
| **Drag** | Still just selects text — no jump |

- While hovered, that passage brightens and gets a 2px edge mark at each end, so two adjacent passages show exactly where one stops
- Hit testing asks "which character is under the pointer?", so blank table cells and trailing space never trigger it
- Do not want it? **Settings › Hover bar** turns it off; click-to-locate keeps working
### 3. Tags: type a letter and pick from the ones you already have

Type in a card's tag box, or in the bar's tag box, and the existing tags that match appear right below:

| Action | Effect |
|---|---|
| Typing | Prefix matches first, then by how often a tag is used |
| `↓` / `↑` | Move the highlight **inside the list** (the card list outside does not move) |
| `Enter` | With a highlight you reached by arrow: applies it. Otherwise: creates the name you typed |
| Click | Applies that tag |
| A new name | A 「创建 #xxx」 row appears below, showing the normalised result |

Details:

- **The list does not flicker while an IME composes**: after the characters commit it re-matches immediately. Enter during composition commits the IME, it does not submit a tag.
- Tags already on this passage are marked 「已有」; clicking one only says so, it never adds a duplicate.
- A tag name is capped at 24 characters; leading `#` and repeated whitespace are normalised away.
- **Tags are one vocabulary across conversations**: a tag created anywhere can be picked everywhere.

### 4. Create tags first, file passages later

Organising often starts with a list of names, not with the passages. Use **＋ 标签** at the right end of the panel's tools row:

| Action | Effect |
|---|---|
| Click 「＋ 标签」 | An input row opens under the tools row |
| `Enter` | Creates the tag and **keeps the focus**, so several can be added in a row |
| Duplicate | Says 「已有 #xxx」, creates nothing and keeps the text (case differences count as duplicates) |
| `Esc` / click elsewhere | Closes the row |

A freshly created tag has no passages, so it shows as **`×0`** under **「全部」› 管理全部标签** — it exists, nothing uses it yet.

- Clicking a `×0` tag **does not filter**; it explains that the tag has no passages yet (filtering by it could only produce an empty list)
- Tag any passage with it and the count becomes `×N`; the name is never duplicated
- Standalone tags appear in the 「全部」 view only: 「本对话」 counts what this conversation holds, not the global vocabulary
- At most 200 tags

### 5. Quote into a message

Two shapes, and **both carry their content — neither is a pointer**:

- 「引用 / 固定并引用」 in the bar: a quote block with its source line goes into the composer
- Type `@` in the composer: the first row is 「固定片段」; once inside, **typing filters it** (matching text and tags), and picking inserts a **reference chip**

Either way the passage really reaches the model, and never expires afterwards.

### 6. Settings: bars, shortcut, storage

**Settings → Pinned passages** (on DSH 0.2.x: **Settings → Plugins → Pinned passages**); on DSH 0.3 the same page is also available from **More → Browse more plugins → dsh-pins → Configure** in the left sidebar.

**Selection toolbar** (one of three) — DSH 0.2.2 added its own 「引用文本」, and the two would claim the same spot:

| Option | Effect |
|---|---|
| **Show both** (「两个都显示」, default) | The host's above the selection, this plugin's below it |
| **This plugin's bar only** (「只用我的」) | The host's button is hidden; its quote rendering keeps working |
| **The host's 「引用文本」 only** (「只用官方」) | This plugin's bar stays out of the way; pinning still works via `Alt+P` and the side panel |

**Keyboard shortcut**: `Alt + P` pins / unpins; turn it off here if it clashes with another extension.

**Hover bar**: pointing at a filed passage shows 取消固定 / 引用 / 标签 / 复制 next to the cursor. Turning it off also removes the hover highlight and the two edge marks; clicking a mark to reveal its card keeps working.

**Backup & restore**: the last section on the settings page; details are in section 8 below.

**Models**: shown as a list of cards — name, endpoint, request model and whether a key is filled; the default model is marked 「已启用」. Clicking a card opens its editor (endpoint / format / request model / key / max tokens / effort / the global quote limit); 「启用」 switches the default model used for summaries; 「复制」 duplicates a model without its key. Editing a non-default model never changes the default.

**Storage used** (read-only):

| Figure | What it is |
|---|---|
| This plugin | passage count, characters, roughly what percentage of this origin's storage |
| Whole origin | key count, characters, roughly what percentage, with a progress bar |
| ≥90% | a reminder banner; when full, the page states plainly that new pins will not be saved |

Recalculates after pinning, deleting or re-tagging.

### 7. The side panel

| Action | Effect |
|---|---|
| Header | Three views (this conversation / all / summaries), four sort orders, search, multi-select tag filter, tag management, Markdown outline export |
| 「全部」 | Sectioned per conversation: a full-width header that sticks while scrolling, alternating surfaces, and a blue marker for the current conversation |
| 「总结」 | Generate and review summaries; search title / body / source; 「新建总结」 and the count live in the fixed header (button left, count right) |
| Filters | The two pin views **keep separate filters**: a tag or search term chosen in 「全部」 does not follow you into 「本对话」, and is still there when you come back. Sort order is a global preference. The summaries view shares the same search term |
| Left sidebar foot | The 「固定片段」 entry, with a count |
| Reference chip in the composer | Click it: the side panel opens and that card pulses |

---

### 8. Backup & restore

A JSON backup is **for restoring on a machine**; the markdown outline in the panel header is **for reading**. Two channels, do not mix them up.

| Action | Result |
|---|---|
| **Export · everything** | One `dsh-pins-backup-<date>.json` with every conversation's passages, standalone tags, sort order and preferences |
| **Export · current conversation** | Only the conversation open in the main column — the side panel does not need to be open |
| **Import** | Pick a file → preview (new / duplicate / conflict / invalid) → confirm. **Merge only, never delete** |

**When to use it**: moving machines, before clearing site data, or keeping a copy somewhere else. The success notice says whether it exported everything or just this conversation.

**What an import does**:

| Situation | Handling |
|---|---|
| Already on this machine | Skipped as a duplicate; **a tag-only difference is unioned**, not treated as a conflict |
| Same id, different content | Local is kept by default; tick rows to overwrite, or open the full diff in a new tab |
| Not on this machine | Added |
| Source conversation is gone | Imported, but the card is marked 「原会话不在本机」: readable and copyable, not jumpable |

After the import you get a one-line summary and a JSON report file (outcome and reason for every record). "Also import preferences" is off by default — ticking it **overwrites** the current interface settings with the ones in the backup.

Both export and import use the download-plus-clipboard channel: if the browser refuses the download, the text is copied to the clipboard and the notice says which path was used.

### 9. Merged pins: extending the same passage

When a new selection **intersects** a filed passage, it is no longer refused — it is merged:

| New selection vs. existing | Result |
|---|---|
| Intersects (even one character) | Merged: span is the union, tags are unioned; the earliest id and pin time survive, and the card keeps its place |
| Touching ends | Two separate passages |
| Exactly the same | Nothing is added; the toolbar says 「取消固定」 |
| Contained in an existing passage | Nothing is added; it says 「已包含在内」 |
| A legacy passage without raw intervals | Not merged; refused as before (compatibility covers only the last version or two) |

A merge only rewrites the anchor and the text; it never adds a record. Tags are a set, so they are unioned. If the merged passage exceeds 2000 characters it is truncated from the start and marked 「已截断」.

### 10. The fragment map

A 「片段地图」 tab next to 「对话」 and 「轨迹」 in the main column. Both layers are three-column grids of blocks (cards inside a block stay two-up):

| Level | Blocks | Cards inside a block | Relations |
|---|---|---|---|
| Global | Conversations with pins grouped by the host's Workspaces; without a workspace service they group by `cwd`; `未分组` and `原会话不在本机` stand alone | The first 6 conversations, current conversation first; `还有 N 个对话` reveals the next batch; headers fold | A connection exists only when one summary cites both sides; the block header shows `↔ projects · summaries`, a conversation card shows `↔ connected conversations` |
| Drilled | That conversation's pins grouped by tag, most-used first; `未打标签` always last | The first 8 pins per block; a multi-tag pin has a full copy in every tag block; `同源 ×n` marks copies | Hovering a card lights every copy; tag block headers show shared-pin counts |

- **Edges off by default**: the top control is `关系线：关 / 块间 / 全部`; `关` shows lines only on hover or pin, `块间` keeps aggregate block-to-block relations visible, `全部` keeps all visible individual relations
- **Hover and pin**: a ~160ms hover traces one hop. Click a conversation's `↔`, a block-header badge, a tag badge, or a pin's `同源` badge to pin it; the state survives the pointer leaving. Click it again, press Esc, or click empty space to release. The header shows pinned state; hovering previews another node and then returns to the pinned one
- **What the counts mean**: a conversation card's `↔ n` counts **distinct connected conversations** (multiple summaries between the same pair are counted in the tooltip and the block badge); a project block badge is `connected projects · summaries`; a tag block badge is `other tags sharing pins`; a label on a tag-to-tag line is `shared pins`
- **Hidden endpoints**: when a target is behind pagination, its line ends on the target block's `还有 N 个对话 / 还有 N 条片段` tile; when the target block is folded, it ends on a dotted header port with the hidden count and names. Clicking either expands the target and pins the source. Hidden same-tag copies are handled the same way
- **Whole-block drag**: drag a block by its header; cards do not move independently. Dragging shows that block's relations and gently nudges neighbours. On release, if the block lands on another one it moves along the smaller overlap axis according to the real block heights; if no clear spot is found it returns to its previous offset instead of accepting an overlap. Later paging, folding or expanding can change a block's height; existing offsets are re-settled in place so the new layout does not leave stacks. The offset stays in memory. Paging and folding are memory-only too, and no new storage key is written
- **Block colours**: every block has a theme color (eight swatches, repeats allowed, stable hash, adjacent blocks differ; `未打标签` and `原会话不在本机` use neutral grey). Block headers, card strips, badges, ports and hover lines inherit it; light and dark themes mix the color with host tokens
- **Camera**: drag empty space to pan, wheel to zoom around the pointer; 「整理」 clears drag offsets, 「适应窗口」 frames the current block layout, 「重置」 returns to 1:1. Entering a layer auto-fits once, up to 1.3× on a wide window; expanding, folding or dragging never moves the camera automatically afterwards
- **Opening and jumping**: clicking a conversation card in the global layer drills into its tag blocks without switching the current conversation; the drill header's `打开对话 →` switches; clicking a pin card switches to the source conversation and locates the passage. A waiting card says 「正在切到对话并定位…」 and failures explain themselves. With nothing pinned, clicking empty space in the drill layer also returns to the global layer; while something is pinned, the first blank click only releases it
- **No relation, no line**: without a cross-conversation summary, or without a shared tag, the line does not exist; the hover-only traces merely draw relations that are already there
- **Dragging, hovering and scrolling never mutate data**: they only change memory state and the DOM; paging, folding and offsets are never written to local storage

### 11. The summaries view

The 「总结」 view generates and reviews summaries; the generation flow is in section 5.

- **Search**: title, body, source conversation names and excerpts all match; multiple terms are AND; the count shows hits / total, and an empty result offers 「清除搜索」
- **Action row**: fixed in the panel header — 「新建总结」 on the left, the count on the right; it does not scroll away with the list
- Export currently covers pins only; exporting summaries is not implemented (the summaries view refuses explicitly instead of exporting the wrong thing)

### 12. Multi-select and batch actions

Selection mode is no longer only for summaries: both pin views can enter it.

| Action | Where | What it does |
|---|---|---|
| Enter selection | 「选择」 in the tools row of 「本对话」 and 「全部」 | A tick box appears on each card; clicking a card toggles it; Enter / Space also toggle |
| Select all in one conversation | The checkbox on each conversation header in 「全部」 (use the selection bar's 「全选」 in 「本对话」) | Selects / clears the pins that conversation currently shows; partially selected shows 「–」; clicking it also enters selection mode |
| Select the current view | 「全选 / 取消全选」 in the selection bar's first row | Selects / clears every visible pin after the current search + tag filter |
| Selected count | First row of the selection bar | `已选 N`; appends `M 条不在当前视图` when search, filters or a conversation switch hide some selected pins |
| Batch tag | 「加标签」 in the second row | Type a new tag or pick an existing one; the dialog shows live how many gain it and how many skip it; one write on confirm |
| Batch quote | 「引用」 in the second row | Inserts into the current composer in tick order; each block keeps its own origin line; the dialog shows the count and total characters |
| Batch unpin | 「取消固定」 in the second row | Removes every selected pin in one commit after confirmation; the transcript is untouched and it cannot be undone |
| Generate a summary | Third row of the selection bar | Same as before: summarize the current selection; the model picked applies to this run only |

- Every batch action opens a confirmation first, listing each pin's source conversation, turn and excerpt; the selection is frozen while the dialog is up, and the dialog executes exactly the list it shows
- Switching between 「本对话」 and 「全部」 keeps the selection; going to 「总结」 clears it (there are no cards to tick there)
- Batch writes are **one commit**: tagging and unpinning each write local storage once, so there is no half-applied state
- Batch quote and single quote both insert into the **current composer**; pins from other conversations are fine, and the origin line names the conversation they came from

## What it does not do

- **No Markdown parsing, no HTML snapshots.** What is stored is the text you selected, plus its turn and offset — readable and portable.
- **It never switches your conversation.** Clicking a card from another conversation in 「全部」 explains itself instead of moving you out of what you are reading.
- **No context injection.** Nothing is ever quietly pushed into the model's context; either you quote it, or the model asks for it explicitly (the latter is not implemented yet).
- **No hidden state.** Pinning is an explicit action, and so is deleting.
- **Map positions are never persisted.** They are just "how I want it right now"; a reload returns to the deterministic project/tag block grid, and 「整理」 does the same.
- **The map draws no weak links.** Two nodes without a shared summary or tag never get a line.

## Known limitations

- **Web only** (`platform: web`). TUI and Desktop have no such surface.
- **Anchors depend on the host's DOM contract** (`data-chat-flow-key`, `data-chat-turn`, `[data-conversation-scroll]`). If the host renames them all at once, durable marks and precise jumps break together — **your data does not** (it is still text, turn and offset), and jumping degrades to a position-based fallback. This is the one risk the plugin cannot verify for itself, so it is written down here.
- **A selection longer than 2000 characters is kept as its first 2000** (the toolbar and the success notice say so at capture time, and the card marks it 「已截断」 with a tooltip). Quotes and chips share that ceiling. Passages saved before 1.0.4 hold only their first 600 characters, and that part cannot be recovered.
- **When the same text appears several times in one message**, the jump picks the occurrence nearest the recorded offset that also passes a text check; if none does, it falls back to the whole message and marks the card 「原文未找到」.
- **The 「全部」 view sorts and filters across every conversation**; with many entries, folding groups or filtering by tag beats scrolling to the bottom.
- **The import report cannot tell "never imported" from "imported, then deleted"**: this plugin keeps no tombstones, so the report only says "not on this machine / source conversation is missing". That is a deliberate trade — a separate storage key for one edge case may never be used by a future version, and deletions would get harder to handle.
- **An imported passage may not jump back to its source**: if it came from another machine, or that conversation was deleted, the card is marked 「原会话不在本机」 — the content is intact, copy and delete still work, only the jump is unavailable. Copying the matching .dsh/sessions back restores it.
- **The fragment map needs the host's `conversation.view` slot.** On older hosts the tab does not appear and nothing else is affected; its jumps rely on `uiWorkspace.openSession`, which reports when missing instead of pretending. Project blocks prefer the host's `workspaces` service, fall back to each Session's `cwd`, and put sessions with neither under `未分组`.

## Compatibility

Verified on: **DSH `0.2.2-rc.5` · Node `24.14.1` · pnpm `12.6.0`** (1.0.3 and earlier were verified on `0.2.0-rc.2`).

**Since DSH `0.2.2`** the host ships its own selection toolbar, 「引用文本」. This plugin is adapted: by default it yields the band above the selection and places itself below it, and the settings can make either one the only one. The host surface is recognised through its public `data-text-interaction-surface` attribute rather than an internal class name — if the host changes that, this plugin simply behaves as if there were no host toolbar and falls back to its old placement.

**Backward compatible**: builds before `0.2.2` work too, with no loss of features. When no host toolbar is found the bar is placed the old way; on an older build the 「host toolbar only」 mode simply hides this plugin's bar (see the table under What's new).

The package declares **no `peerDependencies` and no `engines.dsh`**, deliberately: it imports no Harness package (the browser half only `require`s `react`; the host half is an empty `apply`), and every host interaction is feature-checked and either degrades or reports clearly. Declaring a version range I cannot verify would only block installs.

Upgrading to a newer version never touches the passages you already have, nor the standalone tags you created but have not used yet.

## Development

```
dsh-pins/
├── package.json         bundle manifest: dsh.bundle.patch + dsh.client
├── cordis.patch.yml     inserts one row into the profile
├── index.js             host half (a reserved pinsHost service, currently empty)
├── client.js            browser half: the entire plugin lives in this one file
├── locale/{zh,en}.json  display name and description (the meta.title the marketplace reads)
├── icon.svg             icon (≤ 256 KiB)
└── docs/                install troubleshooting (Chinese)
```

- `test/` and `tools/` live in the repository only: the `files` whitelist in `package.json` keeps them out of the npm package, so installing users never receive them.

For local development, `dsh plugin --profile web add <absolute path>` installs it as a link dependency; edit `client.js` and refresh the page. The `plugin_manager` tool and the Web Plugins page manage the same profile state.

## License

[MIT](LICENSE)
