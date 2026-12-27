/**
 * dsh-pins — browser half.
 *
 * What it adds to the Harness Web UI:
 *   1. a floating action bar over a text selection inside the conversation
 *      (pin / tag / copy), rendered in `shell.overlay`;
 *   2. a right-Sidebar tab, "Pinned passages", listing the pins of the
 *      on-screen Session (or of every Session), each card clamped to at most
 *      three lines, with tag chips and click-to-jump back to the source message;
 *   3. durable state in the browser, keyed by Session id.
 *
 * Anchoring follows the W3C Web Annotation advice: a pin is addressed by the
 * message it came from (the chat timeline's own `data-chat-flow-key`, which the
 * Conversation assembler materialises and keeps stable), and by a quote
 * selector (exact + prefix + suffix) with a relative character offset. No
 * absolute DOM position is ever stored.
 *
 * Failures are reported, never silent: a selection outside a message node, a
 * selection spanning two messages, and a missing Host/Sidebar service each
 * surface as console errors or an in-panel notice instead of a wrong pin.
 *
 * Region map — the `//#region` markers below, in file order. Names only, on
 * purpose: line numbers drift with every edit and a stale number misleads more
 * than no number at all. Search for the marker name.
 *
 *   constants                        plugin ids, storage keys, size limits, host selectors
 *   storage and store                the persisted shape, dedupe, write-failure status
 *   selection reading                DOM selection -> anchor (quote, raw quote, offsets, turn)
 *   jumping back                     locate a pin's passage in a message and scroll/flash it
 *   persistent pin markers           CSS.highlights / <mark> painting over the transcript
 *   styles                           the whole stylesheet, injected once (no backticks inside)
 *   floating action bar              the selection toolbar, its actions and its notices
 *   tags                             the tag manager (panel side) and its row model
 *   export                           the markdown outline builder, download and clipboard fallback
 *   quoting into the composer        build a quote block and hand it to the composer
 *   reference chips in the composer  the `@固定片段` trigger source and the chip payload codec
 *   sidebar panel                    the right-tab body: views, filters, sorting, cards
 *   registration                     slot/tab/service wiring and teardown
 */

window.__ModuleLoader__.load({
  id: 'dsh-pins',
  factory(require) {
    const React = require('react');
    const h = React.createElement;

    //#region constants

    const PKG = 'dsh-pins';
    const TAB_KIND = 'dsh-pins';
    const TAB_ID = 'dsh-pins';
    const STATE_KEY = 'dsh-pins/v1';
    const MODE_KEY = 'dsh-pins/mode';
    /**
     * Standalone tags: names the user created before any passage used them.
     *
     * Kept in its own key on purpose. The main blob is rewritten wholesale by every
     * mutation, and an older build's `normalizeData` keeps only the fields it knows — so a
     * list stored inside the blob would be dropped by a downgraded build on its next write.
     * A key the older build has never heard of is never touched by it.
     */
    const EXTRA_TAGS_KEY = 'dsh-pins/extra-tags';
    /** A vocabulary, not a dataset: past this the list stops being something one can scan. */
    const MAX_EXTRA_TAGS = 200;
    /**
     * How the two selection toolbars share the screen.
     *
     * DSH 0.2.2 ships its own 「引用文本」 action in a shared selection surface, placed 8px
     * above the selection — the same band this plugin's bar used to take. `both` stacks them
     * (ours below, the host's above); the other two modes make one of them the only one.
     */
    const BAR_MODE_KEY = 'dsh-pins/bar-mode';
    const BAR_MODES = ['both', 'pins', 'official'];
    /** Short button labels; the trade-offs live in the per-mode tooltips. */
    const BAR_MODE_LABELS = {
      both: '两个都显示',
      pins: '只用我的',
      official: '只用官方',
    };
    const BAR_MODE_HINTS = {
      both: '官方在上、本插件在下，两条都能点。',
      pins: '隐藏官方的「引用文本」按钮；它的引用渲染照常工作。',
      official: '本插件浮条不再出现；固定仍可用 Alt+P 和右侧面板。',
    };
    /** Read once at start; `setBarMode` keeps it and the stored value in step. */
    let barMode = (() => {
      const raw = readJson(BAR_MODE_KEY, 'both');
      return BAR_MODES.includes(raw) ? raw : 'both';
    })();

    /**
     * Hide the host's selection toolbar when the user asked for ours only.
     *
     * `visibility`, never `display`: the host measures its own surface to position it, and a
     * `display:none` surface measures zero — switching modes mid-session would leave it stuck
     * wherever it was when it last measured.
     */
    function applyBarMode() {
      const root = document.documentElement;
      if (root === null || root === undefined) return;
      if (barMode === 'pins') root.dataset.dshPinsBarMode = 'pins';
      else delete root.dataset.dshPinsBarMode;
    }

    /**
     * Switch toolbar mode, persist it, and tell the open surfaces to re-read it.
     *
     * Only the host surface's **visibility** is ever touched. The plugin that draws
     * 「引用文本」 also registers the UserText quote rule that renders `> ` lines — and this
     * plugin's own quotes are exactly that — so disabling that plugin would take our quote
     * presentation down with it. Hiding one button is the honest limit.
     */
    function setBarMode(mode) {
      const next = BAR_MODES.includes(mode) ? mode : 'both';
      if (next === barMode) return next;
      barMode = next;
      writeJson(BAR_MODE_KEY, next);
      applyBarMode();
      PINS_EVENTS.dispatchEvent(new CustomEvent('bar-mode', { detail: { mode: next } }));
      return next;
    }

    /**
     * Whether Alt+P toggles the pin.
     *
     * Off means the key is left entirely alone — no `preventDefault`, no action — for people
     * whose other tools already claim it. Read at event time, so toggling takes effect
     * without re-binding the listener.
     */
    /**
     * Whether pointing at a filed passage opens its action bar.
     *
     * A preference, not a permission: the pointer layer adds a highlight, two edge marks and a
     * bar near the cursor, and some people simply do not want anything appearing under the
     * mouse. Clicking a mark to reveal its card stays available either way — that is a
     * deliberate click, not a side effect of moving.
     */
    const PIN_HOVER_KEY = 'dsh-pins/hover';
    let pinHoverOn = readJson(PIN_HOVER_KEY, true) !== false;
    function setPinHover(on) {
      pinHoverOn = on !== false;
      writeJson(PIN_HOVER_KEY, pinHoverOn);
      if (!pinHoverOn) clearPinHover();
      PINS_EVENTS.dispatchEvent(new CustomEvent('pin-hover-mode', { detail: { on: pinHoverOn } }));
      return pinHoverOn;
    }
    const SHORTCUT_KEY = 'dsh-pins/shortcut';
    let shortcutOn = readJson(SHORTCUT_KEY, true) !== false;
    /** Persist the switch and tell the open settings page to re-read it. */
    function setShortcut(on) {
      shortcutOn = on !== false;
      writeJson(SHORTCUT_KEY, shortcutOn);
      PINS_EVENTS.dispatchEvent(new CustomEvent('shortcut', { detail: { on: shortcutOn } }));
      return shortcutOn;
    }

    /**
     * Re-read the three preference mirrors from storage.
     *
     * They are module state derived from keys an import can rewrite. Without this, a failed
     * import's rollback restored storage but left the toolbar, hover and Alt+P switches showing
     * values that were no longer stored — the UI and the data disagreed until a refresh.
     */
    function syncPreferencesFromStorage() {
      const storedMode = readJson(BAR_MODE_KEY, 'both');
      barMode = BAR_MODES.includes(storedMode) ? storedMode : 'both';
      pinHoverOn = readJson(PIN_HOVER_KEY, true) !== false;
      shortcutOn = readJson(SHORTCUT_KEY, true) !== false;
      applyBarMode();
      if (!pinHoverOn) clearPinHover();
      PINS_EVENTS.dispatchEvent(new CustomEvent('bar-mode', { detail: { mode: barMode } }));
      PINS_EVENTS.dispatchEvent(new CustomEvent('pin-hover-mode', { detail: { on: pinHoverOn } }));
      PINS_EVENTS.dispatchEvent(new CustomEvent('shortcut', { detail: { on: shortcutOn } }));
    }
    /**
     * How much of one selection is stored, in characters.
     *
     * 600 → 2000 (2026-11-05). The old figure was a storage cap, not a reading preference:
     * the card clamps itself to 2–3 lines and the hover window scrolls, so display never
     * needed the cap's help. At 2000 a page of prose or a 100-line function survives whole,
     * and the quota still holds roughly 780 passages — far more than anyone pins. Truncation
     * itself is unchanged: a longer selection is cut here, the toolbar says so before the
     * click, and the success notice repeats it afterwards. Nothing is marked on the card —
     * a standing badge could not distinguish "cut" from `partial` ("a fragment of its
     * paragraph"), which is true for nearly every pin.
     */
    const MAX_CHARS = 2000;
    /**
     * The cap this plugin shipped before 2000, used only to read old records.
     *
     * Never written. Records made under it were cut at exactly this length, so a text of
     * exactly 600 characters in an old record is treated as truncated — the least wrong
     * inference available, since those records carry no flag and nothing else can tell.
     * A record written by this version always answers from `anchor.truncated` instead.
     */
    const LEGACY_MAX_CHARS = 600;
    /**
     * Geometry of the tag suggestion list.
     *
     * The panel has room for six rows; the floating bar does not, so it shows three and
     * scrolls. Both are *visible* row counts — the list always renders every match and
     * caps only its own height, because a list that silently truncates its matches would
     * hide the tag the user is looking for.
     */
    const SUGGEST_ROWS_PANEL = 6;
    const SUGGEST_ROWS_BAR = 3;
    const SUGGEST_ROW_HEIGHT = 26;
    const TOOLBAR_HEIGHT = 40;
    const TOOLBAR_WIDTH = 220;
    /** How far from the recorded offset a re-located passage may sit, in characters. */
    const LOCATE_WINDOW = 4000;

    const NODE_SELECTOR = '[data-chat-flow-key], [data-chat-node-key]';

    /** Cross-component signals inside the plugin (jump happened, filter requested, notice). */
    const PINS_EVENTS = new EventTarget();

    /**
     * The pin created most recently, remembered for a moment.
     *
     * The panel is often opened *by* the pin that was just made, so the panel that
     * should flash the new card mounts after the event has already fired. Keeping the
     * id here lets that first render catch up instead of losing the feedback.
     */
    let lastPinAdded = null;

    /**
     * Say that a pin was just created, on both surfaces at once.
     *
     * The toast says it too, but the confirmation belongs on the card that appeared;
     * the panel draws that flash on the card's own DOM node (the same mechanism the
     * composer chip uses), so nothing about it has to live in render state.
     */
    function noteNewPin(pin) {
      if (!pin || typeof pin.id !== 'string' || pin.id === '') return;
      lastPinAdded = { pinId: pin.id, at: Date.now() };
      try {
        PINS_EVENTS.dispatchEvent(new CustomEvent('pin-added', { detail: { pinId: pin.id } }));
      } catch (error) {
        console.warn('[dsh-pins] 新固定片段的反馈没能发出', error);
      }
    }

    /**
     * The order the list is shown in.
     *
     * Two families, each with both directions:
     *
     * - `time` — when the passage was pinned. Fine for "what did I just mark".
     * - `context` — where the passage sits in the conversation (turn, then position
     *   inside the message, then the offset within it). This is the "outline" reading
     *   order, and it needs no insertion rule: a new pin simply lands where its source
     *   text already is.
     *
     * A manual order is deliberately not offered yet; it is the one mode that needs
     * rules for insertion, for returning to an automatic order, and for coexisting with
     * the hover expansion, and it would fight the "context order" idea it sits beside.
     */
    const SORT_MODES = ['context-asc', 'context-desc', 'time-desc', 'time-asc'];
    const SORT_LABELS = {
      'context-asc': '原文 ↑',
      'context-desc': '原文 ↓',
      'time-desc': '时间 ↓',
      'time-asc': '时间 ↑',
    };
    const SORT_TITLES = {
      'context-asc': '按原文顺序（从前往后）——新固定会自动落到它在对话里的位置',
      'context-desc': '按原文顺序（从后往前）',
      'time-desc': '按固定时间（新的在前）',
      'time-asc': '按固定时间（旧的在前）',
    };

    function normalizeSort(value) {
      return SORT_MODES.includes(value) ? value : 'context-asc';
    }

    /**
     * A message's position inside its turn, corrected for the loaded window.
     *
     * The position recorded at pin time is an index among the turn's rows *as loaded
     * then*. Paging older history in shifts every row down, so two pins made on either
     * side of a paging boundary were measured on different scales and compared as if
     * they were the same — which is how a passage pinned earlier could sort after a
     * later one.
     *
     * The correction is a high-water mark per message: a message's index may only ever
     * grow, and once a message has been seen at index 7 it stays at 7 even though it
     * later renders at 12. New messages, which appear later in the conversation, get
     * fresh indices that are larger; messages loaded in front of them keep their old
     * ones, which is exactly the order they have in the conversation.
     */
    const stableMsgOrder = new Map();
    const STABLE_ORDER_KEY = 'dsh-pins/msg-order';

    function loadStableMsgOrder() {
      const saved = readJson(STABLE_ORDER_KEY, null);
      if (!saved || typeof saved !== 'object') return;
      for (const [key, value] of Object.entries(saved)) {
        if (typeof value === 'number' && Number.isFinite(value)) stableMsgOrder.set(key, value);
      }
    }

    function saveStableMsgOrder() {
      const plain = {};
      for (const [key, value] of stableMsgOrder) plain[key] = value;
      writeJson(STABLE_ORDER_KEY, plain);
    }

    /**
     * The stable index of one message, given where it renders now.
     *
     * @param key - the message's stable Conversation key.
     * @param turn - its turn number, part of the identity because indices restart per turn.
     * @param observed - its index among the turn's rows right now.
     * @returns the corrected index, never smaller than one seen before.
     */
    function stableOrderFor(key, turn, observed) {
      if (typeof key !== 'string' || key === '') return observed;
      const mapKey = `${turn}:${key}`;
      const known = stableMsgOrder.get(mapKey);
      if (known === undefined) {
        stableMsgOrder.set(mapKey, observed);
        saveStableMsgOrder();
        return observed;
      }
      if (observed > known) return known;
      return observed;
    }

    /**
     * Order one Session's pins.
     *
     * The context comparison is total on purpose: turn, then the position inside the
     * turn, then the offset within the message, then a stable tie-break. Pins made before
     * part of that existed compare equal on the missing key and fall through to the next
     * one, so no pin is ever dropped or reordered at random.
     */
    function sortPins(pins, sort) {
      const mode = normalizeSort(sort);
      const contextOrder = (pin) =>
        typeof pin.anchor?.msgKey === 'string' && pin.anchor.msgKey !== ''
          ? stableOrderFor(pin.anchor.msgKey, pin.anchor.turn ?? 0, pin.anchor.msgOrder ?? 0)
          : (pin.anchor?.msgOrder ?? 0);
      const byContext = (a, b) => {
        const turnDelta = (a.anchor?.turn ?? 0) - (b.anchor?.turn ?? 0);
        if (turnDelta !== 0) return turnDelta;
        const msgDelta = contextOrder(a) - contextOrder(b);
        if (msgDelta !== 0) return msgDelta;
        const offsetDelta = (a.anchor?.rawOffset ?? -1) - (b.anchor?.rawOffset ?? -1);
        if (offsetDelta !== 0) return offsetDelta;
        const pinnedDelta = (a.pinnedAt ?? 0) - (b.pinnedAt ?? 0);
        if (pinnedDelta !== 0) return pinnedDelta;
        return String(a.id).localeCompare(String(b.id));
      };
      const byTime = (a, b) => {
        const delta = (a.pinnedAt ?? 0) - (b.pinnedAt ?? 0);
        if (delta !== 0) return delta;
        return String(a.id).localeCompare(String(b.id));
      };
      const ordered = [...pins];
      if (mode === 'context-asc') ordered.sort(byContext);
      else if (mode === 'context-desc') ordered.sort((a, b) => byContext(b, a));
      else if (mode === 'time-asc') ordered.sort(byTime);
      else ordered.sort((a, b) => byTime(b, a));
      return ordered;
    }

    loadStableMsgOrder();

    //#endregion

    /**
     * Whether the card should say that a pin's stored text was cut.
     *
     * New records answer exactly: `anchor.truncated` is written either way, so it is true
     * only when the selection really was cut and false only when the whole selection is stored.
     * Records made before that flag existed cannot answer, so exactly-at-the-old-cap is
     * treated as cut — that is what the 600 cap did to them.
     *
     * `partial` is deliberately **not** consulted. It means "the selection is only a
     * fragment of its paragraph", which is true for nearly every pin that is not a whole
     * paragraph, and using it here is what put 「已截断」 on ordinary passages.
     */
    function truncatedMark(pin, text) {
      const anchor = pin?.anchor ?? {};
      if (anchor.truncated === true) return true;
      if (anchor.truncated === false) return false;
      return (typeof text === 'string' ? text.length : 0) === LEGACY_MAX_CHARS;
    }

    //#region storage and store

    function readJson(key, fallback) {
      try {
        const raw = globalThis.localStorage?.getItem(key);
        if (raw === null || raw === undefined) return fallback;
        const parsed = JSON.parse(raw);
        return parsed ?? fallback;
      } catch {
        return fallback;
      }
    }

    function writeJson(key, value) {
      try {
        globalThis.localStorage?.setItem(key, JSON.stringify(value));
        return true;
      } catch {
        return false;
      }
    }

    function normalizeData(raw) {
      const data = {
        version: 1,
        order: [],
        sessions: {},
        mode: readJson(MODE_KEY, 'session'),
        // Context order by default: the list reads as an outline of the conversation,
        // which is the point of the wall. An older record has no sort and gets this.
        sort: 'context-asc',
      };
      if (typeof raw !== 'object' || raw === null) return data;
      if (raw.sessions && typeof raw.sessions === 'object') data.sessions = raw.sessions;
      if (Array.isArray(raw.order)) data.order = raw.order.filter((id) => typeof id === 'string');
      data.mode = raw.mode === 'all' ? 'all' : raw.mode === 'summaries' ? 'summaries' : 'session';
      data.sort = normalizeSort(raw.sort);
      return data;
    }

    function relTime(ts) {
      if (typeof ts !== 'number' || ts <= 0) return '';
      const diff = Date.now() - ts;
      if (diff < 60_000) return '刚刚';
      if (diff < 3_600_000) return `${Math.floor(diff / 60_000)} 分钟前`;
      if (diff < 86_400_000) return `${Math.floor(diff / 3_600_000)} 小时前`;
      const days = Math.floor(diff / 86_400_000);
      if (days < 30) return `${days} 天前`;
      const date = new Date(ts);
      return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
    }

    function sourceLabel(pin) {
      const kind = pin.anchor?.kind;
      if (kind === 'user') return '我的提问';
      if (kind === 'assistant-step') return '模型回复';
      if (typeof kind === 'string' && kind !== '') return kind;
      return '消息';
    }

    /**
     * Heading for one Session in the overview.
     *
     * The Session's real title is the preferred source and is read live (see
     * `readSessionTitle`), so renaming a Session updates this heading. When no
     * title exists yet — a brand-new Session has none until its first message — the
     * newest pin's first line stands in, because that is the text the user chose
     * and will recognise.
     */
    function sessionLabel(entry) {
      // The live projection is preferred, the cached title second: the cache is only
      // written when a pin is added, so a rename would otherwise be lost for a Session
      // whose title was read after its last pin.
      if (typeof entry?.liveTitle === 'string' && entry.liveTitle.trim() !== '') return entry.liveTitle.trim();
      if (typeof entry?.title === 'string' && entry.title.trim() !== '') return entry.title.trim();
      const pins = entry?.pins ?? [];
      let newest = null;
      for (const pin of pins) {
        if (newest === null || (pin.pinnedAt ?? 0) > (newest.pinnedAt ?? 0)) newest = pin;
      }
      const text = (newest?.text ?? '').replace(/\s+/g, ' ').trim();
      if (text === '') return `${pins.length} 条固定片段`;
      return text.length > 18 ? `${text.slice(0, 18)}…` : text;
    }

    /**
     * Read one Session's title through the Client session service.
     *
     * Levels are probed most-direct first, because these shapes move between Harness
     * releases: the live Session's projection face, the session list row, the Session
     * snapshot, then the row's `projectionValues` block. Absence is not an error: a
     * Session with no title yet reports an empty string, and callers fall back to the
     * newest pin's text.
     *
     * @returns the title, or an empty string when none is available.
     */
    function readSessionTitle(context, sessionId) {
      if (!sessionId) return '';
      let sessions = null;
      try {
        sessions = context?.get?.('sessions') ?? null;
      } catch {
        return '';
      }
      if (!sessions) return '';

      const clean = (value) => (typeof value === 'string' ? value.trim() : '');
      const row = (() => {
        try {
          return sessions.list?.getSnapshot?.()?.byId?.[sessionId] ?? null;
        } catch {
          return null;
        }
      })();
      const binding = (() => {
        try {
          return sessions.binding?.(sessionId) ?? null;
        } catch {
          return null;
        }
      })();

      const attempts = [
        () => binding?.session?.projections?.faceOf?.('title')?.getSnapshot?.(),
        () => row?.projectionValues?.title,
        () => row?.title,
        () => binding?.session?.getSnapshot?.()?.title,
      ];
      for (const attempt of attempts) {
        try {
          const value = clean(attempt());
          if (value !== '') return value;
        } catch {
          /* try the next shape */
        }
      }
      return '';
    }

    /**
     * Subscribe to one Session's title changes, so a rename lands in the overview.
     *
     * The projection face is preferred: it is fed by the Host's broadcast frames
     * without instantiating the Session. The Session instance is the fallback and
     * is heavier, so it is only used when the face is unavailable.
     *
     * @returns an unsubscribe function, never `null`.
     */
    function subscribeSessionTitle(context, sessionId, onChange) {
      const noop = () => {};
      if (!sessionId) return noop;
      let sessions = null;
      try {
        sessions = context?.get?.('sessions') ?? null;
      } catch {
        return noop;
      }
      if (!sessions) return noop;
      try {
        const session = sessions.binding?.(sessionId)?.session;
        const face = session?.projections?.faceOf?.('title');
        if (face && typeof face.subscribe === 'function') {
          return face.subscribe(() => onChange());
        }
        if (session && typeof session.subscribe === 'function') {
          return session.subscribe(() => onChange());
        }
      } catch {
        /* no subscription surface; the title simply will not follow a rename */
      }
      return noop;
    }

    function normalizeTag(value) {
      return String(value ?? '').trim().replace(/^#+/, '').replace(/\s+/g, ' ').slice(0, 24);
    }

    /**
     * Read the standalone-tag key.
     *
     * Anything unusable is dropped rather than repaired: the list is the user's own
     * vocabulary, and an entry that is not a plain string cannot be guessed at. A missing
     * or malformed key is simply "no extra tags" — this is an optional feature, never an
     * error.
     */
    function normalizeExtraTags(raw) {
      if (!Array.isArray(raw)) return [];
      const seen = new Set();
      const rows = [];
      for (const value of raw) {
        if (typeof value !== 'string') continue;
        const tag = normalizeTag(value);
        if (tag === '' || seen.has(tag)) continue;
        seen.add(tag);
        rows.push(tag);
        if (rows.length >= MAX_EXTRA_TAGS) break;
      }
      return rows;
    }

    /**
     * Every tag in the store, with how many pins carry it.
     *
     * Tags are a cross-Session vocabulary — `#重要` means the same thing in every
     * conversation — so suggestions ignore the panel's per-Session scoping. Deleting keeps
     * its scoping (the tag manager explains why); suggesting and deleting are different
     * promises.
     */
    function tagVocabulary() {
      const counts = new Map();
      for (const [, entry] of store.sessions()) {
        for (const pin of entry.pins ?? []) {
          for (const tag of pin.tags ?? []) {
            const name = String(tag);
            counts.set(name, (counts.get(name) ?? 0) + 1);
          }
        }
      }
      for (const tag of store.extraTags()) {
        // A tag created before any passage used it still belongs to the vocabulary: that is
        // what makes a pre-created name show up in every autocomplete with a count of zero.
        if (!counts.has(tag)) counts.set(tag, 0);
      }
      return [...counts.entries()].map(([tag, count]) => ({ tag, count }));
    }

    /**
     * Rank the vocabulary against what has been typed so far.
     *
     * Matching is case-insensitive even though two tags differing only in case are two
     * separate records: nobody types a capital to find a lowercase tag. Prefix hits rank
     * above interior hits, then the more used tag, then locale order, so the list stays
     * stable while the user types.
     *
     * @param taken - tags already on the pin. They are listed and marked rather than
     *   hidden: "that tag exists but you already have it" is the useful answer.
     */
    function suggestTags(vocabulary, draft, taken) {
      const needle = normalizeTag(draft).toLowerCase();
      if (needle === '') return [];
      const used = taken instanceof Set ? taken : new Set();
      const rows = [];
      for (const entry of vocabulary) {
        const at = entry.tag.toLowerCase().indexOf(needle);
        if (at < 0) continue;
        rows.push({ tag: entry.tag, count: entry.count, hit: at, taken: used.has(entry.tag) });
      }
      rows.sort((left, right) => {
        const rank = (row) => (row.hit === 0 ? 0 : 1);
        if (rank(left) !== rank(right)) return rank(left) - rank(right);
        if (left.count !== right.count) return right.count - left.count;
        return left.tag.localeCompare(right.tag, 'zh-Hans-CN');
      });
      return rows;
    }

    function matchesQuery(pin, query) {
      if (query === '') return true;
      const needle = query.toLowerCase();
      if (typeof pin.text === 'string' && pin.text.toLowerCase().includes(needle)) return true;
      if (Array.isArray(pin.tags)) {
        for (const tag of pin.tags) if (String(tag).toLowerCase().includes(needle)) return true;
      }
      return false;
    }

    /** Substring match over any short label (a Session title, a tag). */
    function matchesText(value, query) {
      if (query === '') return true;
      return String(value ?? '').toLowerCase().includes(query.toLowerCase());
    }

    /**
     * Rough line count a card needs, so a 1-line pin really renders as one line.
     *
     * Explicit line breaks count as lines too: a 40-character code snippet with
     * four breaks is not a one-line card just because it is short.
     */
    function cardLines(text) {
      const value = String(text ?? '');
      const breaks = value.slice(0, 600).split('\n').length;
      const wrapped = value.length <= 30 ? 1 : value.length <= 76 ? 2 : 3;
      return String(Math.max(breaks, wrapped, 1));
    }

    function newId() {
      try {
        if (typeof globalThis.crypto?.randomUUID === 'function') return globalThis.crypto.randomUUID();
      } catch {
        /* fall through to the timestamp form */
      }
      return `p-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
    }

    /**
     * Pin store: plain listener/subscriber state (no `useSyncExternalStore`, so the
     * plugin does not depend on a particular React minor). Every mutation persists
     * first and notifies React second.
     */
    function createStore() {
      let data = normalizeData(readJson(STATE_KEY, null));
      // Read once at start; every extra-tag mutation rewrites this key alone, so the main
      // blob's write path is untouched by the feature.
      let extraTags = normalizeExtraTags(readJson(EXTRA_TAGS_KEY, null));
      const listeners = new Set();
      /**
       * Why the last persistence attempt failed, or `''` when it succeeded.
       *
       * A full storage quota used to be completely silent: the UI reported "已固定 1
       * 条", the record existed in memory, and a refresh wiped it without a single
       * console line. The panel reads this and keeps a warning on screen until a
       * write succeeds again.
       *
       * `persistOk` starts true because nothing has failed yet. Starting it false made
       * a freshly loaded page announce "your work is not being saved" before the user
       * had done anything at all — and an alarm that fires when nothing is wrong is
       * worse than no alarm, because the real one stops being believed.
       */
      let persistError = '';
      let persistOk = true;

      const notify = () => {
        for (const listener of [...listeners]) {
          try {
            listener();
          } catch (error) {
            console.error('[dsh-pins] subscriber failed', error);
          }
        }
      };

      /** Rough usage of this origin's whole storage pool, for the quota message. */
      const usageNote = () => {
        try {
          const store = globalThis.localStorage;
          if (!store) return '';
          let bytes = 0;
          for (let at = 0; at < store.length; at += 1) {
            const key = store.key(at) ?? '';
            bytes += (key.length + (store.getItem(key) ?? '').length) * 2; // UTF-16
          }
          return `（这个站点当前已用约 ${(bytes / 1024 / 1024).toFixed(2)} MB）`;
        } catch {
          return '';
        }
      };

      const describeFailure = (error) => {
        const name = String(error?.name ?? '');
        if (name === 'QuotaExceededError' || name === 'NS_ERROR_DOM_QUOTA_REACHED') {
          return `浏览器存储已满${usageNote()}：这次改动没有保存。删掉一些不再需要的固定片段，或清掉别的插件缓存后就会恢复。`;
        }
        if (globalThis.localStorage === undefined) {
          return '这个页面不允许访问本地存储：改动只存在于内存里，刷新就会丢。';
        }
        return `保存失败（${name || String(error ?? '未知原因')}）：改动没有写入本地存储。`;
      };

      /**
       * Write the whole state, then tell subscribers what happened.
       *
       * @returns whether both keys were written.
       */
      const commit = () => {
        let failure = '';
        try {
          if (globalThis.localStorage === undefined) throw new Error('localStorage unavailable');
          globalThis.localStorage.setItem(STATE_KEY, JSON.stringify(compactData(data)));
          globalThis.localStorage.setItem(MODE_KEY, JSON.stringify(data.mode));
        } catch (error) {
          failure = describeFailure(error);
          console.error('[dsh-pins] 保存固定片段失败', error);
        }
        persistError = failure;
        persistOk = failure === '';
        notify();
        return persistOk;
      };

      /** The same reporting path as `commit`, for the standalone-tag key alone. */
      const commitExtraTags = () => {
        let failure = '';
        try {
          if (globalThis.localStorage === undefined) throw new Error('localStorage unavailable');
          globalThis.localStorage.setItem(EXTRA_TAGS_KEY, JSON.stringify(extraTags));
        } catch (error) {
          failure = describeFailure(error);
          console.error('[dsh-pins] 保存标签清单失败', error);
        }
        persistError = failure;
        persistOk = failure === '';
        notify();
        return persistOk;
      };

      const sessionOf = (sessionId, create) => {
        const key = String(sessionId);
        let entry = data.sessions[key];
        if (!entry || typeof entry !== 'object') {
          if (!create) return undefined;
          entry = { pins: [], firstAt: Date.now(), updatedAt: Date.now() };
          data.sessions[key] = entry;
        }
        if (!Array.isArray(entry.pins)) entry.pins = [];
        return entry;
      };

      const touch = (sessionId, title) => {
        const key = String(sessionId);
        data.order = [key, ...data.order.filter((id) => id !== key)];
        const entry = sessionOf(key, true);
        if (typeof title === 'string' && title.trim() !== '') entry.title = title.trim();
        entry.updatedAt = Date.now();
      };

      const api = {
        subscribe(listener) {
          listeners.add(listener);
          return () => listeners.delete(listener);
        },
        /**
         * Whether the last write reached local storage.
         *
         * The panel shows a standing warning whenever this is false; a mutation that
         * failed silently is worse than one that failed loudly.
         */
        storageStatus() {
          return { ok: persistOk && persistError === '', error: persistError };
        },
        /** Standalone tags as stored, in creation order. */
        extraTags() {
          return extraTags.slice();
        },
        /**
         * Re-read every key this store owns.
         *
         * Import writes storage by hand (there is no transaction to lean on), so the store
         * reloads instead of mirroring that write in memory: one source of truth.
         */
        reload() {
          data = normalizeData(readJson(STATE_KEY, null));
          extraTags = normalizeExtraTags(readJson(EXTRA_TAGS_KEY, null));
          notify();
        },
        /**
         * Add a standalone tag — a name saved before any passage uses it.
         *
         * @returns `{ ok, reason?, tag?, persisted? }`; `duplicate`, `full` and `empty`
         *   are expected answers, not exceptions.
         */
        addExtraTag(tag) {
          const name = normalizeTag(tag);
          if (name === '') return { ok: false, reason: 'empty' };
          if (extraTags.includes(name)) return { ok: false, reason: 'duplicate' };
          if (extraTags.length >= MAX_EXTRA_TAGS) return { ok: false, reason: 'full' };
          extraTags = [...extraTags, name];
          commitExtraTags();
          return { ok: true, tag: name, persisted: persistOk };
        },
        /** Forget a standalone tag; tags still carried by pins are unaffected. */
        removeExtraTag(tag) {
          const name = normalizeTag(tag);
          const next = extraTags.filter((each) => each !== name);
          if (next.length === extraTags.length) return false;
          extraTags = next;
          commitExtraTags();
          return true;
        },
        /** Whether the most recent mutating call reached local storage. */
        lastPersisted: true,
        getMode() {
          return data.mode === 'all' ? 'all' : data.mode === 'summaries' ? 'summaries' : 'session';
        },
        setMode(mode) {
          data.mode = mode === 'all' ? 'all' : mode === 'summaries' ? 'summaries' : 'session';
          api.lastPersisted = commit();
        },
        getSort() {
          return normalizeSort(data.sort);
        },
        /** Step to the next order, in the fixed cycle the header button walks. */
        cycleSort() {
          const at = SORT_MODES.indexOf(normalizeSort(data.sort));
          data.sort = SORT_MODES[(at + 1) % SORT_MODES.length];
          api.lastPersisted = commit();
          return data.sort;
        },
        /** Pins of one Session in the order the user chose. */
        list(sessionId) {
          const entry = sessionOf(sessionId, false);
          if (!entry || entry.pins.length === 0) return [];
          return sortPins(entry.pins, normalizeSort(data.sort));
        },
        count(sessionId) {
          return sessionOf(sessionId, false)?.pins.length ?? 0;
        },
        /** `[sessionId, entry]` for every Session holding pins, most recently pinned first. */
        sessions() {
          const rows = [];
          for (const [sessionId, entry] of Object.entries(data.sessions)) {
            if (!entry || !Array.isArray(entry.pins) || entry.pins.length === 0) continue;
            rows.push([sessionId, entry, typeof entry.updatedAt === 'number' ? entry.updatedAt : 0]);
          }
          rows.sort((a, b) => b[2] - a[2]);
          return rows.map(([sessionId, entry]) => [sessionId, entry]);
        },
        tags(sessionId) {
          const seen = new Set();
          for (const pin of api.list(sessionId)) {
            for (const tag of pin.tags ?? []) seen.add(tag);
          }
          return [...seen].sort((a, b) => a.localeCompare(b, 'zh-Hans-CN'));
        },
        /**
         * Delete a tag from every pin, across every Session.
         *
         * The overview has one tag list over all Sessions, and the per-Session view
         * manages only its own: a delete must never reach into conversations the user
         * is not looking at.
         *
         * @param sessionId - the Session to clear, or `undefined` for all of them.
         * @returns how many pins the tag was removed from.
         */
        removeTagEverywhere(sessionId, tag) {
          if (sessionId === undefined || sessionId === null) {
            let touched = 0;
            for (const id of Object.keys(data.sessions)) touched += api.removeTagEverywhere(id, tag);
            return touched;
          }
          const entry = sessionOf(sessionId, false);
          if (!entry) return 0;
          let touched = 0;
          for (const pin of entry.pins) {
            const current = pin.tags ?? [];
            if (!current.includes(tag)) continue;
            pin.tags = current.filter((each) => each !== tag);
            touched += 1;
          }
          if (touched > 0) {
            entry.updatedAt = Date.now();
            api.lastPersisted = commit();
          }
          return touched;
        },
        get(sessionId, id) {
          return sessionOf(sessionId, false)?.pins.find((pin) => pin.id === id);
        },
        /** The pin for one passage, if that exact passage is already pinned. */
        find(sessionId, anchor) {
          return sessionOf(sessionId, false)?.pins.find((pin) => sameAnchor(pin.anchor, anchor));
        },
        /**
         * The pin closest to one passage, with how far away it was.
         *
         * "Nearest in the message" is a distance, not an identity: two selections in one
         * long reply are routinely hundreds of characters apart, and treating the nearer
         * one as "the same passage" made a new selection extend the previous pin instead
         * of creating its own. So the distance is returned rather than judged here, and
         * the callers that ask "is this already pinned?" require an exact passage match.
         *
         * @returns `{ pin, distance }`; `distance` is `Infinity` when nothing matched and
         *   `0` when the passage is pinned already.
         */
        findNearestByFlowKey(sessionId, flowKey, rawOffset) {
          if (typeof flowKey !== 'string' || flowKey === '') return { pin: undefined, distance: Number.POSITIVE_INFINITY };
          const pins = sessionOf(sessionId, false)?.pins ?? [];
          let best = null;
          let bestDistance = Number.POSITIVE_INFINITY;
          for (const pin of pins) {
            const distance = anchorDistance(pin.anchor, flowKey, rawOffset);
            if (distance === Number.POSITIVE_INFINITY) continue;
            if (distance < bestDistance) {
              best = pin;
              bestDistance = distance;
            }
          }
          return { pin: best ?? undefined, distance: bestDistance };
        },
        add(sessionId, pin, title) {
          const entry = sessionOf(sessionId, true);
          // One message holds many pins; only the same passage is a duplicate.
          const existing = entry.pins.find((each) => sameAnchor(each.anchor, pin.anchor));
          if (existing) {
            // A pin created before the display form existed has no raw text; pinning
            // the same passage again upgrades it in place instead of doing nothing.
            if (typeof existing.anchor?.rawQuote !== 'string' && typeof pin.anchor?.rawQuote === 'string') {
              existing.anchor = { ...existing.anchor, ...pin.anchor };
              if (typeof pin.text === 'string' && pin.text !== '') existing.text = pin.text;
              entry.updatedAt = Date.now();
              api.lastPersisted = commit();
            }
            return existing;
          }
          const record = {
            ...pin,
            // Display text keeps the selection's line breaks; the anchor keeps the
            // normalized form the locator and the search work in.
            text: typeof pin.text === 'string' && pin.text !== '' ? pin.text : pinQuote(pin),
            id: newId(),
            pinnedAt: Date.now(),
          };
          entry.pins = [...entry.pins, record];
          touch(sessionId, title);
          // Told to the caller, never written into the record: whether this write
          // reached storage is a fact about this moment, not about the pin.
          api.lastPersisted = commit();
          noteNewPin(record);
          return record;
        },
        remove(sessionId, id) {
          const entry = sessionOf(sessionId, false);
          if (!entry) return;
          entry.pins = entry.pins.filter((pin) => pin.id !== id);
          if (Array.isArray(entry.order)) entry.order = entry.order.filter((each) => each !== id);
          entry.updatedAt = Date.now();
          if (entry.pins.length === 0) delete data.sessions[String(sessionId)];
          api.lastPersisted = commit();
        },
        /**
         * Replace several pins with one, in a single commit.
         *
         * A merge rewrites one record and deletes its neighbours. Going through `update` then
         * `remove` would write storage twice, and a failure in the middle would leave the list
         * half-merged: the survivor extended, its neighbours still there — two overlapping
         * passages, which is exactly the state the merge was meant to remove.
         *
         * @param sessionId - the Session.
         * @param survivorId - the pin that keeps its id and `pinnedAt`.
         * @param merged - fields to write onto the survivor (`text`, `anchor`, `tags`);
         *   `id` and `pinnedAt` are ignored on purpose.
         * @param absorbedIds - ids to drop after the survivor is updated; the survivor is ignored.
         * @returns the updated survivor, or null when it no longer exists.
         */
        merge(sessionId, survivorId, merged, absorbedIds) {
          const entry = sessionOf(sessionId, false);
          if (!entry) return null;
          const survivor = entry.pins.find((pin) => pin.id === survivorId);
          if (!survivor) return null;
          const patch = { ...(merged ?? {}) };
          delete patch.id;
          delete patch.pinnedAt;
          Object.assign(survivor, patch);
          const drop = new Set((absorbedIds ?? []).filter((id) => id !== survivorId));
          if (drop.size > 0) {
            entry.pins = entry.pins.filter((pin) => !drop.has(pin.id));
            if (Array.isArray(entry.order)) entry.order = entry.order.filter((each) => !drop.has(each));
          }
          entry.updatedAt = Date.now();
          api.lastPersisted = commit();
          // The survivor changed shape: flash it like a fresh pin, so the merge is visible.
          noteNewPin(survivor);
          return survivor;
        },
        /**
         * Add a tag to one pin.
         *
         * Adding is deliberately not a toggle: an input that removes a label when you
         * type the same word again is impossible to predict, so removal lives on the
         * chips and the trash buttons alone. A repeat add reports `false` and the
         * caller tells the user the tag is already there.
         *
         * @returns whether the pin gained the tag.
         */
        addTag(sessionId, id, tag) {
          const pin = api.get(sessionId, id);
          if (!pin) return false;
          const current = pin.tags ?? [];
          if (current.includes(tag)) return false;
          pin.tags = [...current, tag];
          const entry = sessionOf(sessionId, true);
          entry.updatedAt = Date.now();
          api.lastPersisted = commit();
          return true;
        },
        /** Remove one tag from one pin. @returns whether anything changed. */
        removeTag(sessionId, id, tag) {
          const pin = api.get(sessionId, id);
          if (!pin) return false;
          const current = pin.tags ?? [];
          if (!current.includes(tag)) return false;
          pin.tags = current.filter((each) => each !== tag);
          const entry = sessionOf(sessionId, true);
          entry.updatedAt = Date.now();
          api.lastPersisted = commit();
          return true;
        },
        /**
         * Add one tag to several pins in a single commit.
         *
         * A batch edit is one user gesture, so it has to be one write: a per-pin
         * `addTag` loop commits N times, and a quota failure halfway would leave half
         * the selection tagged with nothing on screen saying which half. Pins that
         * already carry the tag are left untouched and counted, not treated as errors.
         *
         * @param entries - `{ sessionId, pinId }` rows from the batch dialog.
         * @param tag - the tag name; normalized here so a caller cannot store `#` or blanks.
         * @returns `{ added, skipped, missing }` counts.
         */
        addTagMany(entries, tag) {
          const name = normalizeTag(tag);
          const result = { added: 0, skipped: 0, missing: 0 };
          if (name === '') return result;
          const touched = new Set();
          for (const row of entries ?? []) {
            const pin = api.get(row?.sessionId, row?.pinId);
            if (!pin) {
              result.missing += 1;
              continue;
            }
            const current = pin.tags ?? [];
            if (current.includes(name)) {
              result.skipped += 1;
              continue;
            }
            pin.tags = [...current, name];
            touched.add(String(row.sessionId));
            result.added += 1;
          }
          if (result.added > 0) {
            for (const sessionId of touched) {
              const entry = sessionOf(sessionId, false);
              if (entry) entry.updatedAt = Date.now();
            }
            api.lastPersisted = commit();
          }
          return result;
        },
        /**
         * Remove several pins in a single commit.
         *
         * Unpinning never touches the conversation itself, so this is exactly the
         * per-pin `remove` (including dropping a Session that became empty and its
         * saved order) done once. It returns how many pins actually disappeared, so
         * the caller's notice reports the truth even when a pin was already gone.
         *
         * @param entries - `{ sessionId, pinId }` rows from the batch dialog.
         * @returns how many pins were removed.
         */
        removeMany(entries) {
          const bySession = new Map();
          for (const row of entries ?? []) {
            if (typeof row?.sessionId !== 'string' || typeof row?.pinId !== 'string') continue;
            if (!bySession.has(row.sessionId)) bySession.set(row.sessionId, new Set());
            bySession.get(row.sessionId).add(row.pinId);
          }
          let removed = 0;
          for (const [sessionId, ids] of bySession) {
            const entry = sessionOf(sessionId, false);
            if (!entry) continue;
            const before = entry.pins.length;
            entry.pins = entry.pins.filter((pin) => !ids.has(pin.id));
            const gone = before - entry.pins.length;
            if (gone === 0) continue;
            if (Array.isArray(entry.order)) entry.order = entry.order.filter((each) => !ids.has(each));
            entry.updatedAt = Date.now();
            if (entry.pins.length === 0) delete data.sessions[String(sessionId)];
            removed += gone;
          }
          if (removed > 0) api.lastPersisted = commit();
          return removed;
        },
      };

      return api;
    }

    const store = createStore();

    //#endregion

    //#region selection reading

    /** Injectable seam over `window.getSelection`, so the reading logic stays unit-testable. */
    const dom = {
      range() {
        try {
          const selection = window.getSelection();
          if (!selection || selection.rangeCount === 0 || selection.isCollapsed) return null;
          return selection.getRangeAt(0);
        } catch {
          return null;
        }
      },
    };

    /** Which kind of markdown block a selection landed in, as the DOM reveals it at pin time. */
    function blockKindOf(element) {
      try {
        if (element.closest('pre, [data-code-block], .md-code-block')) return 'code';
        if (element.closest('table')) return 'table';
        if (element.closest('blockquote')) return 'quote';
        if (element.closest('li')) return 'list';
      } catch {
        /* an element detached mid-read falls back to prose */
      }
      return 'prose';
    }

    /** The language label a fenced code block advertises, when the DOM carries one. */
    function codeLanguageOf(element) {
      try {
        const banner = element.closest('[data-code-block], .md-code-block')?.querySelector('[data-code-block-banner], [data-lang], code[class*="language-"]');
        const raw =
          banner?.getAttribute?.('data-lang') ??
          /language-([\w+#-]+)/.exec(banner?.className ?? '')?.[1] ??
          '';
        return String(raw).trim().slice(0, 16);
      } catch {
        return '';
      }
    }

    /**
     * Read a browser selection as a durable pin anchor.
     *
     * Three things are captured, and each has one job:
     *
     * - `raw` keeps the selection exactly as the DOM serialized it, line breaks
     *   and indentation included. It is the display text, the copy source, and the
     *   first choice when re-locating the passage.
     * - `quote` (the whitespace-normalized form) is **derived**, never stored: `anchorQuote`
     *   collapses `rawQuote` on read. Writing it too duplicated ~31% of an anchor's text.
     * - `block`, `lang`, and `partial` are facts only observable while the DOM is in
     *   front of us; they tell the renderer how to lay the passage out later.
     *
     * @returns a delivery-ready anchor, or `{ ok: false, reason }` when the
     *   selection is empty, outside a message node, or spans several messages.
     */
    function readAnchor(range) {
      if (!range) return { ok: false, reason: 'empty' };
      const rawText = (() => {
        try {
          return String(range.toString());
        } catch {
          return '';
        }
      })();
      const normalized = rawText.replace(/\s+/g, ' ');
      const text = normalized.trim() === '' ? '' : normalized;
      if (text === '') return { ok: false, reason: 'empty' };

      const startElement = range.startContainer.nodeType === 1 ? range.startContainer : range.startContainer.parentElement;
      const endElement = range.endContainer.nodeType === 1 ? range.endContainer : range.endContainer.parentElement;
      if (!startElement || !endElement) return { ok: false, reason: 'empty' };

      const source = startElement.closest?.(NODE_SELECTOR) ?? null;
      if (!source) return { ok: false, reason: 'outside' };
      const target = endElement.closest?.(NODE_SELECTOR) ?? null;
      const sourceKey = source.getAttribute('data-chat-flow-key') ?? source.getAttribute('data-chat-node-key');
      const targetKey = target?.getAttribute('data-chat-flow-key') ?? target?.getAttribute('data-chat-node-key');
      if (!sourceKey || sourceKey !== targetKey) return { ok: false, reason: 'multi' };

      // Measure the raw selection, not the normalized one: a deeply indented code block
      // collapses to a short `text` while the stored raw quote (the shadow's string) can be far
      // longer. Deciding on one string and cutting another is how the cap ended up lying.
      const truncated = rawText.length > MAX_CHARS;
      // Cut the raw selection first; the normalized locator quote is derived from it on read
      // (`anchorQuote`), never stored twice.
      const rawQuote = truncated ? rawText.slice(0, MAX_CHARS) : rawText;

      let offset = -1;
      let rawOffset = -1;
      try {
        const before = document.createRange();
        before.selectNodeContents(source);
        before.setEnd(range.startContainer, range.startOffset);
        const beforeText = String(before.toString());
        rawOffset = beforeText.length;
        offset = beforeText.replace(/\s+/g, ' ').length;
      } catch {
        offset = -1;
        rawOffset = -1;
      }

      const singleBlock = blockKindOf(startElement) === blockKindOf(endElement) ? blockKindOf(startElement) : 'prose';
      // Where this message sits inside its turn, so context order has a key that works
      // across every message kind. Read from the rows, because the engine's own ordering
      // key is an opaque namespace; `msgKey` is carried along so the index can be
      // corrected against a window that may have grown since an earlier pin.
      const placement = messageOrderInTurn(source);

      // Whether the selection is only part of its block: a fact only observable at
      // pin time, and the one the renderer needs to say "this is a fragment".
      const partial = (() => {
        try {
          const block = startElement.closest('pre, p, li, blockquote, table, h1, h2, h3, h4, h5, h6') ?? startElement;
          const whole = String(block.textContent ?? '').replace(/\s+/g, ' ').trim();
          return whole !== '' && whole !== text.trim();
        } catch {
          return false;
        }
      })();

      return {
        ok: true,
        anchor: {
          sessionId: '',
          flowKey: sourceKey,
          node: source.getAttribute('data-chat-node-key') ?? sourceKey,
          kind: source.getAttribute('data-chat-flow-kind') ?? '',
          turn: Number(source.getAttribute('data-chat-turn') ?? 0) || 0,
          // `seq` is left out on purpose: the row does not carry it, and the value
          // has to be resolved from the turn outline when a jump needs to page
          // history. Writing a placeholder here is what made "source order" and
          // "jump to unloaded history" silently wrong.
          offset,
          rawOffset,
          rawLength: rawQuote.length,
          rawQuote,
          // Where this message sits inside its turn, so context order has a key that
          // works across every message kind. Read from the rows, because the engine's
          // own ordering key is an opaque namespace.
          msgOrder: placement.order,
          msgKey: placement.key,
          block: singleBlock,
          lang: singleBlock === 'code' ? codeLanguageOf(startElement) : '',
          partial,
          // Always written: "not truncated" is a fact worth persisting too. Omitting it made the
          // question unanswerable for new records and forced a length heuristic onto them.
          truncated,
        },
        text: rawQuote,
        truncated,
      };
    }

    /** Whether a DOM node belongs to this plugin's own UI, so a selection there never pins. */
    function isOwnUi(node) {
      try {
        const element = node?.nodeType === 1 ? node : node?.parentElement;
        return Boolean(element?.closest?.('[data-dsh-pins]'));
      } catch {
        return false;
      }
    }

    /**
     * Position of one message inside its turn, in rendering order.
     *
     * The engine's own ordering (`data-chat-anchor-key` = `kind.length:kind` + id) is an
     * internal namespace that cannot be decoded into numbers, so the order is taken
     * from the rendered rows instead: their document order is the conversation's order,
     * independent of message kind. Combined with the turn number this is what makes
     * "context order" real — a pin added late still lands where its text sits.
     *
     * @returns the 0-based index of this message among the turn's rendered rows.
     */
    function messageOrderInTurn(element) {
      try {
        const turn = String(element.getAttribute('data-chat-turn') ?? '');
        const key = element.getAttribute('data-chat-flow-key') ?? element.getAttribute('data-chat-node-key');
        const rows = [...document.querySelectorAll('[data-chat-flow-key]')].filter(
          (row) => row.getAttribute('data-chat-turn') === turn,
        );
        const at = rows.findIndex(
          (row) => (row.getAttribute('data-chat-flow-key') ?? row.getAttribute('data-chat-node-key')) === key,
        );
        // The index is corrected against the high-water mark in `stableOrderFor`, so a
        // window that grew since an earlier pin cannot reorder the two.
        return { order: at >= 0 ? at : 0, key: typeof key === 'string' ? key : '' };
      } catch {
        return { order: 0, key: '' };
      }
    }

    /**
     * The interval an anchor occupies in raw text, or null when it has none.
     *
     * Raw is the space the painted range lives in: it counts the text the projection keeps
     * (hidden and aria-hidden content), so overlap answers agree with what the user sees.
     */
    function rawInterval(anchor) {
      const start = Number(anchor?.rawOffset);
      const length = Number(anchor?.rawLength);
      if (!Number.isFinite(start) || start < 0 || !Number.isFinite(length) || length <= 0) return null;
      return { start, end: start + length };
    }

    /**
     * The interval in whitespace-collapsed text — what `offset` was measured in.
     *
     * Records written before raw ranges existed only have this one, so it stays as the fallback;
     * comparing a raw offset against a collapsed one would be mixing two units.
     */
    function quoteInterval(anchor) {
      const start = Number(anchor?.offset);
      const length = anchorQuote(anchor).length;
      if (!Number.isFinite(start) || start < 0 || length <= 0) return null;
      return { start, end: start + length };
    }

    /** Intersection; touching ends are not an overlap (two passages that meet are two). */
    function intervalsIntersect(left, right) {
      return left.start < right.end && right.start < left.end;
    }

    /**
     * Decide what pinning one selection does to the pins already filed in its row.
     *
     * Four outcomes, and the caller must show every one of them:
     * - `same`      — this exact range is already filed (the bar offers "取消固定");
     * - `contained` — the selection sits inside an existing pin and adds nothing;
     * - `merge`     — it intersects one or more pins: they become one passage covering the union,
     *                  keeping the earliest pin's id and `pinnedAt` and the union of their tags;
     * - `refuse`    — a record without a raw interval also overlaps. Merging would need an interval
     *                  it never recorded, so the old "already overlaps" refusal stands.
     *
     * Touching ends do not merge: two passages that meet exactly are two passages. Everything is
     * compared in raw text when both sides have it (the space the marks are painted in) and in
     * collapsed text otherwise — never one against the other.
     *
     * Pure: no DOM, no storage, no text slicing. The caller slices the row between
     * `union.start` and `union.end` (at most `options.maxChars`) and writes the merged pin.
     *
     * @param pins - the session's pins.
     * @param candidate - the new selection's anchor; `candidate.tags` are the tags about to be set.
     * @param options.maxChars - cap for the merged passage (default `MAX_CHARS`).
     * @returns `{ kind }` plus, for `merge`: `champion` (survivor), `absorbed` (pins to delete,
     *   champion excluded), `union` (raw interval), `truncated`, `tags`.
     */
    function planMerge(pins, candidate, options) {
      const limit = Number.isFinite(options?.maxChars) && options.maxChars > 0 ? options.maxChars : MAX_CHARS;
      const row = String(candidate?.flowKey ?? '');
      const node = String(candidate?.node ?? row);
      const mineRaw = rawInterval(candidate);
      const mineQuote = quoteInterval(candidate);
      if (row === '') return { kind: 'none' };
      if (!mineRaw && !mineQuote) return { kind: 'none' };
      const related = [];
      for (const pin of pins ?? []) {
        const value = pin?.anchor;
        if (!value || String(value.flowKey ?? '') !== row) continue;
        if (String(value.node ?? value.flowKey ?? '') !== node) continue;
        related.push(pin);
      }
      const sameRange = (left, right) => {
        const a = rawInterval(left);
        const b = rawInterval(right);
        if (a && b) return a.start === b.start && a.end === b.end;
        if (a || b) return false;
        const quote = anchorQuote(left);
        return quote !== '' && quote === anchorQuote(right);
      };
      for (const pin of related) {
        if (sameRange(pin.anchor, candidate)) return { kind: 'same', pin };
      }
      const mergeable = [];
      const blocked = [];
      for (const pin of related) {
        const theirsRaw = rawInterval(pin.anchor);
        if (mineRaw && theirsRaw) {
          if (intervalsIntersect(mineRaw, theirsRaw)) mergeable.push(pin);
          continue;
        }
        // Mixed spaces cannot be merged: fall back to the collapsed interval only to decide
        // whether the old refusal applies.
        const mine = quoteInterval(candidate);
        const theirs = quoteInterval(pin.anchor);
        if (mine && theirs && intervalsIntersect(mine, theirs)) blocked.push(pin);
      }
      if (mergeable.length === 0) {
        return blocked.length > 0 ? { kind: 'refuse', blocked: blocked[0] } : { kind: 'none' };
      }
      const absorbed = [...mergeable];
      let start = Math.min(mineRaw.start, ...absorbed.map((pin) => rawInterval(pin.anchor).start));
      let end = Math.max(mineRaw.end, ...absorbed.map((pin) => rawInterval(pin.anchor).end));
      // Transitive closure: the growing union can reach a pin the selection never touched.
      let changed = true;
      while (changed) {
        changed = false;
        for (const pin of related) {
          if (absorbed.includes(pin)) continue;
          const span = rawInterval(pin.anchor);
          if (!span) continue;
          if (span.start < end && start < span.end) {
            absorbed.push(pin);
            start = Math.min(start, span.start);
            end = Math.max(end, span.end);
            changed = true;
          }
        }
      }
      if (blocked.length > 0) return { kind: 'refuse', blocked: blocked[0] };
      const champion = [...absorbed].sort((left, right) => {
        const byTime = (Number(left.pinnedAt) || 0) - (Number(right.pinnedAt) || 0);
        if (byTime !== 0) return byTime;
        return String(left.id) < String(right.id) ? -1 : 1;
      })[0];
      const championSpan = rawInterval(champion.anchor);
      const tags = [];
      const seen = new Set();
      const addTag = (tag) => {
        const name = normalizeTag(tag);
        if (name === '' || seen.has(name)) return;
        seen.add(name);
        tags.push(name);
      };
      for (const pin of absorbed) for (const tag of Array.isArray(pin.tags) ? pin.tags : []) addTag(tag);
      for (const tag of Array.isArray(candidate.tags) ? candidate.tags : []) addTag(tag);
      const union = { start, end };
      const truncated = union.end - union.start > limit;
      if (truncated) union.end = union.start + limit;
      const championTags = Array.isArray(champion.tags) ? champion.tags : [];
      const sameTags = tags.length === championTags.length && tags.every((tag) => championTags.includes(tag));
      // The selection is exactly the champion's own interval and brings no new tag: nothing to do.
      if (
        absorbed.length === 1 &&
        !truncated &&
        championSpan &&
        championSpan.start === union.start &&
        championSpan.end === union.end &&
        sameTags
      ) {
        return { kind: 'contained', pin: champion };
      }
      return {
        kind: 'merge',
        champion,
        absorbed: absorbed.filter((pin) => pin !== champion),
        union,
        truncated,
        tags,
      };
    }

    /**
     * Whether two pins address the same passage.
     *
     * A passage is identified by its message *and* its text: one message may hold many
     * pins, so keying on the message alone would allow only the first one and treat
     * every later selection in that message as "already pinned".
     *
     * Text alone is not enough either. The two forms are compared independently,
     * because a pin written before the raw form existed has only the normalized quote,
     * and the normalized form loses the whitespace that separates two genuinely
     * different passages in the same paragraph.
     */
    function sameAnchor(left, right) {
      if (!left || !right) return false;
      if (left.flowKey !== right.flowKey) return false;
      if (typeof left.rawQuote === 'string' && typeof right.rawQuote === 'string') {
        if (left.rawQuote !== right.rawQuote) return false;
      } else {
        const leftQuote = anchorQuote(left);
        if (leftQuote === '' || leftQuote !== anchorQuote(right)) return false;
      }
      // The same words can appear twice in one message, and they are two passages. A different
      // block inside the same row is already different; when both records carry a raw range, the
      // ranges have to intersect too. Without ranges the text is all there is.
      if (left.node && right.node && left.node !== right.node) return false;
      const leftSpan = rawInterval(left);
      const rightSpan = rawInterval(right);
      if (!leftSpan || !rightSpan) return true;
      return intervalsIntersect(leftSpan, rightSpan);
    }

    /**
     * The whitespace-normalized quote of an anchor, derived when it is not stored.
     *
     * Storing `quote` duplicated information: it is exactly `rawQuote` with runs of whitespace
     * collapsed — what `readAnchor` used to write by hand. Readings go through this accessor so
     * older pins (which still carry the field) and newer ones (which do not) behave identically.
     */
    function anchorQuote(anchor) {
      if (typeof anchor?.quote === 'string' && anchor.quote !== '') return anchor.quote;
      return typeof anchor?.rawQuote === 'string' ? anchor.rawQuote.replace(/\s+/g, ' ') : '';
    }

    /** The same derivation, for a whole pin. */
    function pinQuote(pin) {
      return anchorQuote(pin?.anchor);
    }

    /**
     * Drop `anchor.quote` **only when it equals exactly what would be derived**.
     *
     * A pin written by an older version can hold a quote whose normalization differs. Dropping
     * that would silently change the string the locator searches for, so the comparison comes
     * first: compaction is provably lossless, not merely "lossless in theory".
     */
    function compactAnchor(anchor) {
      if (!anchor || typeof anchor !== 'object') return anchor;
      if (typeof anchor.quote !== 'string') return anchor;
      const rawQuote = typeof anchor.rawQuote === 'string' ? anchor.rawQuote : '';
      if (rawQuote === '') return anchor;
      if (anchor.quote !== rawQuote.replace(/\s+/g, ' ')) return anchor;
      const { quote, ...rest } = anchor;
      return rest;
    }

    /** A pin as it should be stored: the same record, minus derivable anchor fields. */
    function compactPin(pin) {
      if (!pin || typeof pin !== 'object') return pin;
      const anchor = compactAnchor(pin.anchor);
      return anchor === pin.anchor ? pin : { ...pin, anchor };
    }

    /**
     * Every pin in compact form, for serialization.
     *
     * Returns the original object when nothing changed, so a store with no legacy pins costs
     * one shallow scan per commit and rewrites nothing.
     */
    function compactData(data) {
      if (!data || typeof data !== 'object' || !data.sessions || typeof data.sessions !== 'object') return data;
      let changed = false;
      const sessions = {};
      for (const [id, entry] of Object.entries(data.sessions)) {
        const pins = Array.isArray(entry?.pins) ? entry.pins : null;
        if (!pins) {
          sessions[id] = entry;
          continue;
        }
        let touched = false;
        const next = pins.map((pin) => {
          const compact = compactPin(pin);
          if (compact !== pin) touched = true;
          return compact;
        });
        if (touched) {
          changed = true;
          sessions[id] = { ...entry, pins: next };
        } else {
          sessions[id] = entry;
        }
      }
      return changed ? { ...data, sessions } : data;
    }
    /**
     * How close a pin sits to one offset inside its message, in characters.

     *
     * Used to pick which pin a live selection refers to when one message holds
     * several: `Infinity` means "a different message, not a candidate".
     */
    function anchorDistance(anchor, flowKey, rawOffset) {
      if (!anchor || anchor.flowKey !== flowKey) return Number.POSITIVE_INFINITY;
      if (!Number.isFinite(rawOffset) || !Number.isFinite(anchor.rawOffset)) return Number.POSITIVE_INFINITY;
      return Math.abs(anchor.rawOffset - rawOffset);
    }

    /**
     * How near a pin must be to count as "the same passage" when only a distance can
     * tell. A few characters covers a repeated read of the same range; anything larger
     * is a different passage in the same message, and creating a second pin is right.
     */
    const SAME_PASSAGE_SLACK = 4;

    /**
     * Resolve one live selection to the pin it refers to, if that passage is pinned.
     *
     * @param store - the pin store.
     * @param sessionId - Session the selection is in.
     * @param anchor - the freshly read anchor.
     * @returns the pin, or `undefined` when this passage is not pinned yet.
     */
    function findExistingPin(store, sessionId, anchor) {
      if (!sessionId || !anchor) return undefined;
      const exact = store.find(sessionId, anchor);
      if (exact) return exact;
      // Only a pin with no recorded position can be recognised by proximity: that is the
      // migration case, not the normal one.
      const { pin, distance } = store.findNearestByFlowKey(sessionId, anchor.flowKey, anchor.rawOffset);
      if (pin && Number.isFinite(distance) && distance <= SAME_PASSAGE_SLACK && typeof pin.anchor?.rawQuote !== 'string') {
        return pin;
      }
      return undefined;
    }

    /**
     * Find a filed passage that a new selection would overlap.
     *
     * Overlapping passages are refused rather than merged. Two markers that intersect cannot
     * be told apart in the transcript — a click would have to guess which passage the user
     * means — and the same words filed twice both clutter the panel and waste storage.
     *
     * Intervals are compared in raw text when both records carry a raw range (the space the
     * painted mark lives in), and in whitespace-collapsed text otherwise — never one against
     * the other. **Touching ends are not an overlap**: two passages that meet exactly are two
     * passages. An anchor whose interval cannot be read at all never counts as overlapping —
     * refusing a passage the plugin cannot even place would be worse than letting one through.
     *
     * @returns the pin that blocks the selection, or null.
     */
    function findOverlappingPin(pins, anchor) {
      const row = String(anchor?.flowKey ?? '');
      const mineRaw = rawInterval(anchor);
      const mineQuote = quoteInterval(anchor);
      if (row === '' || (!mineRaw && !mineQuote)) return null;
      const node = String(anchor?.node ?? row);
      for (const pin of pins ?? []) {
        const other = pin?.anchor;
        if (!other || String(other.flowKey ?? '') !== row) continue;
        if (String(other.node ?? other.flowKey ?? '') !== node) continue;
        const theirRaw = rawInterval(other);
        const theirQuote = quoteInterval(other);
        // One unit for both sides: raw when both have it, collapsed otherwise.
        const mine = mineRaw && theirRaw ? mineRaw : mineQuote;
        const theirs = mineRaw && theirRaw ? theirRaw : theirQuote;
        if (!mine || !theirs) continue;
        if (intervalsIntersect(mine, theirs)) return pin;
      }
      return null;
    }

    /**
     * Turn a merge plan into one stored pin.
     *
     * The plan only knows intervals; this reads the row's text over the union and rebuilds the
     * fields that describe *this* passage rather than the old one: the raw quote, the block kind
     * (a union that starts in a paragraph and ends in a list is prose), `partial`, and whether
     * the cap cut it.
     *
     * @returns `{ record, absorbed, truncated }`, or null when the row or its text is no longer
     *   readable — writing a passage the index cannot vouch for is worse than refusing.
     */
    function commitMerge(sessionId, plan, candidate) {
      const row = findFlowRow(candidate?.flowKey);
      if (!row) return null;
      const index = cachedIndex(row);
      const start = plan.union.start;
      const end = plan.union.end;
      const text = index.raw.slice(start, end);
      if (text === '') return null;
      const nodeAt = (offset) => index.nodes.find((entry) => offset >= entry.start && offset < entry.end)?.node ?? null;
      const startNode = nodeAt(start);
      const endNode = nodeAt(Math.max(start, end - 1)) ?? startNode;
      const startElement = startNode?.parentElement ?? null;
      const endElement = endNode?.parentElement ?? startElement;
      const startKind = startElement ? blockKindOf(startElement) : 'prose';
      const endKind = endElement ? blockKindOf(endElement) : startKind;
      const block = startKind === endKind ? startKind : 'prose';
      let partial = false;
      try {
        const blockElement = startElement?.closest?.('pre, p, li, blockquote, table, h1, h2, h3, h4, h5, h6') ?? startElement;
        const whole = String(blockElement?.textContent ?? '').replace(/\s+/g, ' ').trim();
        partial = whole !== '' && whole !== text.replace(/\s+/g, ' ').trim();
      } catch {
        partial = false;
      }
      const champion = plan.champion;
      const anchor = {
        ...champion.anchor,
        sessionId: String(sessionId),
        rawOffset: start,
        rawLength: text.length,
        rawQuote: text,
        block,
        lang: block === 'code' && startElement ? codeLanguageOf(startElement) : '',
        partial,
        truncated: plan.truncated === true,
      };
      // A legacy record may carry a stored `quote`; it has to describe the new raw text or the
      // locator would search for words this record no longer holds.
      if (typeof anchor.quote === 'string') anchor.quote = text.replace(/\s+/g, ' ');
      const merged = store.merge(
        sessionId,
        champion.id,
        { text, anchor, tags: plan.tags },
        plan.absorbed.map((pin) => pin.id),
      );
      if (!merged) return null;
      // The survivor's cached range still describes the PRE-merge interval, and the row's DOM did
      // not change, so the next pass would happily reuse it: the mark stays on the old passage and
      // the union is never painted. Forget this row's located ranges and re-locate against the new
      // anchor. (The absorbed pins are pruned by the pass itself: they are no longer in the store.)
      dropLocatedFor(row);
      scheduleMarkers(false);
      return { record: merged, absorbed: plan.absorbed.length, truncated: plan.truncated === true };
    }

    /**
     * Count passages that still overlap another passage.
     *
     * Only records filed before the rule existed can reach this: new writes are refused.
     * Reported in settings and never rewritten — deleting someone's passages to tidy up a rule
     * those passages predate would be exactly the data loss this project keeps refusing.
     */
    function countOverlappingPins(pins) {
      const byNode = new Map();
      for (const pin of pins ?? []) {
        const anchor = pin?.anchor;
        const raw = rawInterval(anchor);
        const quote = quoteInterval(anchor);
        if (!raw && !quote) continue;
        const key = `${String(anchor.flowKey ?? '')}\u0000${String(anchor.node ?? anchor.flowKey ?? '')}`;
        const rows = byNode.get(key);
        if (rows) rows.push({ raw, quote });
        else byNode.set(key, [{ raw, quote }]);
      }
      let count = 0;
      for (const rows of byNode.values()) {
        // One unit for the whole group: raw when every record has a raw range, collapsed
        // otherwise. Intervals measured against different text are not comparable.
        const useRaw = rows.every((row) => row.raw);
        const spans = rows
          .map((row) => (useRaw ? row.raw : row.quote))
          .filter(Boolean)
          .sort((left, right) => left.start - right.start);
        let reach = -1;
        for (const row of spans) {
          if (row.start < reach) count += 1;
          if (row.end > reach) reach = row.end;
        }
      }
      return count;
    }

    //#endregion

    //#region jumping back

    /**
     * Index a message node's rendered text.
     *
     * Three views of the same nodes, because three callers need different things:
     *
     * - `raw` is the text nodes concatenated exactly as the DOM serializes them,
     *   which is what `Range.toString()` returns for a whole-row selection. A
     *   stored raw quote that came from this row matches at one unique offset, so
     *   `index.raw.indexOf(rawQuote)` is an exact answer rather than an estimate.
     * - `spaced` is `raw` with every whitespace run collapsed to one space, the
     *   same normalization the selection reader applies. It locates quotes whose
     *   original whitespace changed (a re-rendered block, a collapsed blank line).
     * - `packed` is the earlier, browser-like packing. It is kept because existing
     *   pins were resolved against it.
     *
     * Each normalized view carries a map back to raw offsets, so any located
     * interval resolves to a live Range — the only thing the highlighter accepts.
     */
    function indexText(root) {
      const nodes = [];
      let raw = '';

      const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
        acceptNode(node) {
          if (!node.nodeValue) return NodeFilter.FILTER_REJECT;
          const parent = node.parentElement;
          if (!parent) return NodeFilter.FILTER_REJECT;
          const tag = parent.tagName;
          if (tag === 'SCRIPT' || tag === 'STYLE') return NodeFilter.FILTER_REJECT;
          // No visibility filtering here on purpose. `raw` has to equal what `Range.toString()`
          // returns over the same row, because that is how the stored quote was produced: skipping
          // aria-hidden (KaTeX keeps a screen-reader copy) or folded text shifts every offset after
          // it, so the same words stop matching. Indexing hidden text is harmless — a mark painted
          // there is invisible until the block is opened, and opening it is one click away.
          return NodeFilter.FILTER_ACCEPT;
        },
      });

      let seen = 0;
      let node = walker.nextNode();
      while (node) {
        const value = node.nodeValue;
        nodes.push({ node, start: seen, end: seen + value.length });
        raw += value;
        seen += value.length;
        node = walker.nextNode();
      }

      const buildRunView = (collapseAll) => {
        let text = '';
        const map = [0];
        for (let at = 0; at < raw.length; ) {
          if (/\s/.test(raw[at])) {
            const from = at;
            while (at < raw.length && /\s/.test(raw[at])) at += 1;
            const spansNodes = nodes.some((entry) => from < entry.start && at > entry.start);
            const boundary = collapseAll || spansNodes || /\s/.test(raw[from - 1] ?? ' ') || /\s/.test(raw[at] ?? '');
            if (boundary) {
              map[map.length - 1] = from;
              text += ' ';
              map.push(at);
            } else {
              map[map.length - 1] = from;
            }
            continue;
          }
          text += raw[at];
          map.push(at + 1);
          at += 1;
        }
        return { text, map };
      };

      const packedView = buildRunView(false);
      const spacedView = buildRunView(true);

      const rangeForRaw = (from, to) => {
        if (nodes.length === 0 || to <= from) return null;
        const first = nodes.find((entry) => from >= entry.start && from < entry.end);
        if (!first) return null;
        const last = nodes.find((entry) => to > entry.start && to <= entry.end) ?? first;
        try {
          const range = document.createRange();
          range.setStart(first.node, from - first.start);
          range.setEnd(last.node, Math.max(0, Math.min(to - last.start, last.node.nodeValue.length)));
          return range;
        } catch {
          return null;
        }
      };

      const rangeForView = (view, start, end) => {
        if (nodes.length === 0 || view.text.length === 0) return null;
        const from = view.map[Math.max(0, Math.min(start, view.text.length))];
        const to = view.map[Math.max(0, Math.min(end, view.text.length))];
        if (from === undefined || to === undefined) return null;
        return rangeForRaw(from, to);
      };

      return {
        raw,
        packed: packedView.text,
        packedMap: packedView.map,
        spaced: spacedView.text,
        spacedMap: spacedView.map,
        nodes,
        rangeFor: (start, end) => rangeForView(packedView, start, end),
        rangeForSpaced: (start, end) => rangeForView(spacedView, start, end),
        rangeForRaw,
      };
    }

    function clearPulse() {
      for (const element of document.querySelectorAll('[data-dsh-pins-flash]')) element.removeAttribute('data-dsh-pins-flash');
      try {
        globalThis.CSS?.highlights?.delete('dsh-pins-flash');
      } catch {
        /* the highlight registry is optional */
      }
    }

    /** Highlight one live Range for two seconds, through the Custom Highlight API when present. */
    function flashRange(range) {
      try {
        const registry = globalThis.CSS?.highlights;
        if (registry && typeof globalThis.Highlight === 'function') {
          const highlight = new globalThis.Highlight(range);
          registry.set('dsh-pins-flash', highlight);
          window.setTimeout(() => {
            if (registry.get('dsh-pins-flash') === highlight) registry.delete('dsh-pins-flash');
          }, 2200);
          return true;
        }
      } catch {
        /* the block-level flash still applies */
      }
      return false;
    }

    //#region persistent pin markers

    /**
     * Draw a durable marker on every pinned passage that is currently rendered.
     *
     * A pin must be findable again by eye, so the mark stays as long as the pin
     * does. Two mechanisms:
     *
     * - The CSS Custom Highlight API (`CSS.highlights`) paints a range without
     *   touching the DOM, which is the safe choice in a timeline that re-renders
     *   while it streams. Highlight ranges go stale as the document changes, so
     *   they are recomputed on a throttle.
     * - Where that API is missing, the range is wrapped in a `<mark>` styled by
     *   this plugin; each recomputation unwraps the previous one first.
     *
     * Only the Session on screen is marked, so switching Sessions never claims
     * pins that belong elsewhere.
     */
    const markerState = {
  sessionId: null,
  refreshTimer: null,
  refreshSoon: false,
  observer: null,
  indexCache: new WeakMap(),
  applying: false,
  ranges: new Map(),
  /** Last located range per pin, so a pass only re-locates the rows that changed. */
  located: new Map(),
  /** What is currently painted, compared by identity to skip redundant repaints. */
  painted: [],
};

    /** Forget every located range that belongs to one row, so the next pass re-locates it. */
    function dropLocatedFor(row) {
      for (const [pinId, entry] of markerState.located) {
        if (entry?.row === row) markerState.located.delete(pinId);
      }
    }
    /** Per-row text index, reused until the row's DOM changes (the observer clears it). */
    function cachedIndex(row) {
      const hit = markerState.indexCache.get(row);
      if (hit) return hit;
      const fresh = indexText(row);
      markerState.indexCache.set(row, fresh);
      return fresh;
    }

    function markedRows() {
      try {
        // Scoped to the transcript when the host exposes its scroll container. A document-wide
        // query walks the sidebars, the composer and the settings pages on every pass, and
        // this pass runs on every streamed token. The attribute is part of the host contract
        // this plugin already relies on; without it the query falls back to the document.
        const scope = document.querySelector('[data-conversation-scroll]') ?? document;
        const found = [];
        for (const row of scope.querySelectorAll('[data-chat-flow-key],[data-chat-anchor-key]')) {
          if (row.closest('[data-dsh-pins]')) continue;
          // Folded process rows stay mounted (hidden="until-found"). A highlight painted into one
          // is invisible, so this pass leaves them alone; the card reports why instead.
          if (row.closest('[hidden]')) continue;
          found.push(row);
        }
        return found;
      } catch {
        return [];
      }
    }

    /**
     * Whether a located range is inside a searchable-hidden subtree.
     *
     * Folding never unmounts the DOM: the host puts hidden="until-found" on the row, or on a
     * disclosure inside it. The passage is still indexed (that is what makes it findable at all
     * once the projection is consistent), but a mark painted there cannot be seen — so the card
     * says "folded" instead of promising a highlight.
     */
    function isFoldedRange(range) {
      const node = range?.commonAncestorContainer ?? null;
      const element = node?.nodeType === 1 ? node : node?.parentElement ?? null;
      try {
        return element?.closest?.('[hidden]') != null;
      } catch {
        return false;
      }
    }

    /**
     * Locate one stored passage inside an indexed row.
     *
     * The same words often appear more than once in one message — a heading and
     * the paragraph under it, a repeated term — so "the first match wins" marks the
     * wrong place. Every candidate occurrence is therefore scored against the
     * stored offset and the closest one is chosen, and the resolved range is
     * verified to be that passage before it is returned.
     *
     * Search order, most precise first:
     *   1. the raw quote, which is exact for a pin whose row has not changed;
     *   2. the normalized quote against the same whitespace-collapsed view the
     *      selection reader used;
     *   3. the browser-like packed view, which is what existing pins were resolved
     *      against.
     *
     * The returned range is *exactly* the stored passage. Short quotes used to be grown to
     * the surrounding word boundaries so a two-word pin stayed findable by eye; that widening
     * was removed because the painted range now has to equal the stored one. Overlap refusal,
     * the hover target and click-to-reveal all compare these intervals, and a shading wider
     * than the record made "which passage is this?" unanswerable at the edges. The old S15
     * complaint — pinning 「前面各节」 marked 「与前面各节」 — disappeared with the widening.
     *
     * @returns `{ range, verdict }` — `'exact'` for a quote match, `'message'` when
     *   the passage could not be found (the caller then highlights the message).
     */
    function locateQuote(row, pin) {
      try {
        const index = cachedIndex(row);
        const anchor = pin?.anchor ?? {};
        const rawQuote = typeof anchor.rawQuote === 'string' && anchor.rawQuote !== '' ? anchor.rawQuote : '';
        const normQuote = anchorQuote(anchor);
        if (rawQuote === '' && normQuote === '') return { range: null, verdict: 'message' };

        const hint = typeof anchor.offset === 'number' && anchor.offset >= 0 ? anchor.offset : -1;
        const near = hint < 0 ? 0 : Math.max(0, hint - LOCATE_WINDOW);
        const far = hint < 0 ? Number.MAX_SAFE_INTEGER : hint + (normQuote.length || 0) + LOCATE_WINDOW;

        /** Collect every occurrence of `needle` in `text`, closest to `hint` first. */
        const occurrences = (text, needle) => {
          const hits = [];
          if (needle === '' || text === '') return hits;
          let at = text.indexOf(needle);
          while (at >= 0 && hits.length < 200) {
            hits.push(at);
            at = text.indexOf(needle, at + 1);
          }
          if (hint < 0 || hits.length < 2) return hits;
          return hits.sort((a, b) => Math.abs(a - hint) - Math.abs(b - hint));
        };

        const candidates = [];
        for (const at of occurrences(index.raw, rawQuote)) {
          candidates.push({ mode: 'raw', at, length: rawQuote.length, delta: 0, verdict: 'exact' });
        }
        for (const at of occurrences(index.spaced, normQuote)) {
          candidates.push({ mode: 'spaced', at, length: normQuote.length, delta: Math.abs(at - hint), verdict: 'exact' });
        }
        for (const at of occurrences(index.packed, normQuote)) {
          candidates.push({ mode: 'packed', at, length: normQuote.length, delta: Math.abs(at - hint) + 1, verdict: 'exact' });
        }

        let best = null;
        for (const candidate of candidates) {
          if (candidate.mode === 'raw' && hint >= 0) candidate.delta = Math.abs(candidate.at - (anchor.rawOffset ?? hint));
          if (hint >= 0 && candidate.mode !== 'raw' && (candidate.at < near || candidate.at > far)) continue;
          if (best === null || candidate.delta < best.delta) best = candidate;
        }
        if (best === null) return { range: null, verdict: 'message' };

        const view = best.mode === 'raw' ? null : best.mode === 'spaced' ? index.spaced : index.packed;
        const toRawOffset = (position) => {
          if (best.mode === 'raw') return position;
          const map = best.mode === 'spaced' ? index.spacedMap : index.packedMap;
          const mapped = map?.[position];
          return typeof mapped === 'number' ? mapped : position;
        };

        const start = best.at;
        const length = best.length;

        const range = best.mode === 'raw'
          ? index.rangeForRaw(start, start + length)
          : best.mode === 'spaced'
            ? index.rangeForSpaced(start, start + length)
            : index.rangeFor(start, start + length);
        if (!range) return { range: null, verdict: 'message' };

        // Final check: the resolved range must actually read as the stored passage.
        // A mismatch means the mapping drifted, and marking the message beats
        // marking the wrong words.
        const expected = (view ?? index.raw).slice(start, start + length);
        const actual = (() => {
          try {
            return String(range.toString()).replace(/\s+/g, ' ');
          } catch {
            return '';
          }
        })();
        const wanted = best.mode === 'raw' ? expected.replace(/\s+/g, ' ') : expected;
        if (actual !== wanted) return { range: null, verdict: 'message' };

        return { range, verdict: best.verdict, offset: toRawOffset(start) };
      } catch (error) {
        console.error('[dsh-pins] 定位固定片段失败', error);
        return { range: null, verdict: 'message' };
      }
    }

    function unwrapMarks() {
      try {
        for (const mark of document.querySelectorAll('mark[data-dsh-pins-mark]')) {
          const parent = mark.parentNode;
          if (!parent) continue;
          while (mark.firstChild) parent.insertBefore(mark.firstChild, mark);
          parent.removeChild(mark);
        }
      } catch {
        /* a partially unwrapped DOM is harmless: the next pass retries */
      }
    }

    /**
     * Marking outcome per pin id, rewritten by every marker pass.
     *
     * A pin whose passage cannot be re-located while its message *is* on screen is
     * a defect worth showing: the card says so instead of silently losing its mark.
     * `pending` means the message is not mounted (scrolled away or paged out), which
     * is normal and must not be reported as a failure.
     */
    const markerReport = new Map();

    function reportMarker(id, status) {
      if (markerReport.get(id) === status) return;
      markerReport.set(id, status);
      PINS_EVENTS.dispatchEvent(new Event('markers'));
    }

    function applyMarkers() {
      // The observer stays connected while the pass runs. Disconnecting it left a
      // window in which an edit inside a marked row went unnoticed and the marks
      // stayed stale; the re-entrancy guard below is what prevents the pass from
      // scheduling itself.
      if (markerState.applying) return;
      markerState.applying = true;
      try {
        const sessionId = markerState.sessionId;
        const registry = globalThis.CSS?.highlights;
        const canUseHighlight = Boolean(registry) && typeof globalThis.Highlight === 'function';

        const ranges = [];
        // Geometry for the pointer path: pin id -> live Range, rebuilt by every pass.
        markerState.ranges.clear();
        const seen = new Set();
        if (sessionId) {
          const rows = markedRows();
          // One lookup table per pass. Asking every row about every pin made a long
          // conversation quadratic, and this pass runs on every streamed token. First
          // occurrence wins, exactly like the scan it replaces.
          const byKey = new Map();
          for (const row of rows) {
            const flow = row.getAttribute('data-chat-flow-key');
            if (flow && !byKey.has(flow)) byKey.set(flow, row);
            const anchor = row.getAttribute('data-chat-anchor-key');
            if (anchor && !byKey.has(anchor)) byKey.set(anchor, row);
          }
          // Built once per pass and only when a pin's row is not visible: folding hides the
          // row itself, and "your passage is in a folded block" is a different answer from
          // "not on screen". Nothing is painted for these rows.
          let foldedByKey = null;
          const foldedRowFor = (flowKey) => {
            if (typeof flowKey !== 'string' || flowKey === '') return null;
            if (foldedByKey === null) {
              foldedByKey = new Map();
              try {
                const scope = document.querySelector('[data-conversation-scroll]') ?? document;
                for (const row of scope.querySelectorAll('[data-chat-flow-key],[data-chat-anchor-key]')) {
                  if (row.closest('[data-dsh-pins]') || !row.closest('[hidden]')) continue;
                  const flow = row.getAttribute('data-chat-flow-key');
                  if (flow && !foldedByKey.has(flow)) foldedByKey.set(flow, row);
                  const anchor = row.getAttribute('data-chat-anchor-key');
                  if (anchor && !foldedByKey.has(anchor)) foldedByKey.set(anchor, row);
                }
              } catch {
                /* no DOM, no fold information */
              }
            }
            return foldedByKey.get(flowKey) ?? null;
          };
          for (const pin of store.list(sessionId)) {
            seen.add(pin.id);
            const row = byKey.get(pin.anchor?.flowKey) ?? null;
            if (!row) {
              reportMarker(pin.id, foldedRowFor(pin.anchor?.flowKey) ? 'folded' : 'pending');
              continue;
            }
            // Reuse the previous range when the row still holds it: a Range tracks the DOM,
            // so an unchanged row needs no re-location at all. Streaming mutates one row at a
            // time, and without this every pass re-located every pin in the conversation.
            const cached = markerState.located.get(pin.id);
            // Reuse only when the row still holds the passage: a cached range whose boundary
            // nodes were replaced by a re-render must be re-located, or every later pass keeps
            // painting (and hit-testing) a detached range.
            const reusable =
              cached &&
              cached.row === row &&
              row.isConnected === true &&
              cached.range &&
              cached.range.startContainer?.isConnected !== false &&
              cached.range.endContainer?.isConnected !== false;
            const located = reusable ? cached : Object.assign({ row }, locateQuote(row, pin));
            markerState.located.set(pin.id, located);
            if (located.range) {
              ranges.push(located.range);
              markerState.ranges.set(pin.id, located.range);
              // A located range can still be invisible: the passage sits inside a disclosure that
              // is folded. Reporting "ok" would promise a mark the user cannot see.
              reportMarker(pin.id, isFoldedRange(located.range) ? 'folded' : 'ok');
            } else {
              reportMarker(pin.id, 'miss');
            }
          }
        }
        for (const id of [...markerReport.keys()]) {
          if (!seen.has(id)) markerReport.delete(id);
        }
        // A deleted pin must not linger in the location cache: nothing visits it again, so the
        // entry would live for the rest of the page's life and keep its row alive with it.
        for (const id of [...markerState.located.keys()]) {
          if (!seen.has(id)) markerState.located.delete(id);
        }

        if (canUseHighlight) {
          // Replacing the registry entry in one call keeps the previous marks visible until
          // the new ones are ready, so a refresh never blanks them. When the very same Range
          // objects come back — which is the normal case while a different row streams — the
          // registry already paints exactly this, and re-setting it only costs a repaint.
          const painted = markerState.painted;
          const unchanged =
            ranges.length === painted.length && ranges.every((range, index) => range === painted[index]);
          if (!unchanged) {
            if (ranges.length > 0) registry.set('dsh-pins-mark', new globalThis.Highlight(...ranges));
            else registry.delete('dsh-pins-mark');
            markerState.painted = ranges.slice();
          }
        } else {
          unwrapMarks();
          for (const range of ranges) {
            try {
              const mark = document.createElement('mark');
              mark.setAttribute('data-dsh-pins-mark', '');
              range.surroundContents(mark);
            } catch {
              /* a range crossing element boundaries cannot be wrapped; skip it */
            }
          }
        }
      } catch (error) {
        console.error('[dsh-pins] 绘制固定标记失败', error);
      } finally {
        markerState.applying = false;
      }
    }

    /**
     * Ask for the marks to be redrawn.
     *
     * `immediate` skips the coalescing delay and is what the DOM watcher asks for,
     * because that is the case the user sees as a lag. The cache of affected rows is
     * dropped by the watcher itself, so this only schedules work. The pass runs out
     * of a timer rather than synchronously so several mutations in one frame cost
     * one redraw, and so a throw inside the pass cannot leave the scheduler
     * believing a refresh is still pending.
     */
    function scheduleMarkers(immediate) {
      const urgent = immediate === true;
      // Coalescing only applies to ordinary requests. An immediate one used to return early when a
      // 120ms timer was already pending, which swallowed exactly the redraw the watcher asked for
      // because the user is looking at it.
      if (!urgent && (markerState.refreshSoon === true || markerState.refreshTimer !== null)) return;
      if (markerState.refreshTimer !== null) window.clearTimeout(markerState.refreshTimer);
      markerState.refreshSoon = urgent;
      markerState.refreshTimer = window.setTimeout(() => {
        markerState.refreshTimer = null;
        markerState.refreshSoon = false;
        try {
          applyMarkers();
        } catch (error) {
          console.error('[dsh-pins] 标记刷新失败，下次 DOM 变化时会重试', error);
        }
      }, urgent ? 0 : 120);
    }

    function setMarkedSession(sessionId) {
      const next = sessionId === undefined || sessionId === null ? null : String(sessionId);
      if (markerState.sessionId === next) {
        scheduleMarkers(false);
        return;
      }
      markerState.sessionId = next;
      // A different conversation means every cached row belongs to another session.
      markerState.indexCache = new WeakMap();
      markerState.located.clear();
      scheduleMarkers(false);
    }

    //#region pin hover

    /** Wait this long over a passage before its action bar appears. */
    const PIN_HOVER_DWELL = 120;
    /** Keep it this long after the pointer leaves, so the bar can be reached. */
    const PIN_HOVER_GRACE = 160;

    const pinHoverState = { pinId: null, x: 0, y: 0, dwellTimer: 0, graceTimer: 0, frame: 0, lastEvent: null, down: null };

    /**
     * The text position under a viewport point, or null.
     *
     * Caret resolution rather than rectangle maths: `::highlight` paints glyphs, so a
     * rectangle around a range also covers the blank parts of a table cell or the end of a
     * justified line. Asking the document "which character is under the pointer?" answers the
     * question the user is actually asking, and it is what keeps the hover bar off empty
     * space inside a pinned area.
     */
    function caretPoint(x, y) {
      try {
        if (typeof document.caretPositionFromPoint === 'function') {
          const position = document.caretPositionFromPoint(x, y);
          if (!position || !position.offsetNode) return null;
          return { node: position.offsetNode, offset: position.offset };
        }
        if (typeof document.caretRangeFromPoint === 'function') {
          const range = document.caretRangeFromPoint(x, y);
          if (!range) return null;
          return { node: range.startContainer, offset: range.startOffset };
        }
      } catch {
        /* a point outside the viewport throws in some engines */
      }
      return null;
    }

    /**
     * The pin whose passage contains a viewport point, or null.
     *
     * Only passages that were located exactly take part: a pin marked as a whole message
     * cannot answer "where in the message", so it stays out of the pointer path.
     */
    function pinAtPoint(x, y) {
      const point = caretPoint(x, y);
      if (!point) return null;
      let boundary = null;
      for (const [pinId, range] of markerState.ranges) {
        // A cached range can outlive the nodes it points at when a row re-renders. The observer
        // normally drops it first, but a detached boundary makes `comparePoint` throw and the
        // click would then look like a miss — so a stale range is dropped here and a repaint
        // is asked for, which re-locates it.
        if (range.startContainer?.isConnected === false || range.endContainer?.isConnected === false) {
          markerState.ranges.delete(pinId);
          markerState.located.delete(pinId);
          scheduleMarkers(true);
          continue;
        }
        let side;
        try {
          side = range.comparePoint(point.node, point.offset);
        } catch {
          continue;
        }
        if (side !== 0) continue;
        // A point exactly on the start or end boundary also belongs to the neighbouring
        // passage. A point strictly inside wins; a boundary-only match is kept as a fallback
        // so the first and last character of a passage still hover as that passage.
        const atStart = range.startContainer === point.node && range.startOffset === point.offset;
        const atEnd = range.endContainer === point.node && range.endOffset === point.offset;
        if (!atStart && !atEnd) return pinId;
        if (boundary === null) boundary = pinId;
      }
      return boundary;
    }

    /**
     * Emphasise the hovered passage with its own highlight entry.
     *
     * A separate registry name is the only way to give one passage a different colour: the
     * shared `dsh-pins-mark` entry paints every pin together, so it cannot say "this one".
     */
    function paintHoverHighlight(pinId) {
      const registry = globalThis.CSS?.highlights;
      if (!registry) return;
      const range = pinId === null ? null : markerState.ranges.get(pinId) ?? null;
      try {
        if (range && typeof globalThis.Highlight === 'function') registry.set('dsh-pins-focus', new globalThis.Highlight(range));
        else registry.delete('dsh-pins-focus');
      } catch {
        /* an unsupported Highlight constructor must not take the pointer path down */
      }
    }

    /** Where the two edge bars go for one passage, in viewport coordinates. */
    function hoverGeometry(pinId) {
      const range = markerState.ranges.get(pinId);
      if (!range) return null;
      let rects = [];
      try {
        rects = [...range.getClientRects()].filter((rect) => rect.width > 0 && rect.height > 0);
      } catch {
        return null;
      }
      if (rects.length === 0) return null;
      const first = rects[0];
      const last = rects[rects.length - 1];
      return {
        marks: [
          { x: first.left, y: first.top, height: first.height },
          { x: last.right, y: last.top, height: last.height },
        ],
      };
    }

    /** Tell the hover layer what to draw, or that nothing is hovered. */
    function publishPinHover(pinId, x, y) {
      const geometry = pinId === null ? null : hoverGeometry(pinId);
      PINS_EVENTS.dispatchEvent(
        new CustomEvent('pin-hover', {
          detail:
            pinId === null || geometry === null
              ? null
              : { pinId, sessionId: markerState.sessionId, x, y, marks: geometry.marks },
        }),
      );
    }

    function clearPinHover() {
      window.clearTimeout(pinHoverState.dwellTimer);
      window.clearTimeout(pinHoverState.graceTimer);
      pinHoverState.dwellTimer = 0;
      pinHoverState.graceTimer = 0;
      if (pinHoverState.pinId === null) return;
      pinHoverState.pinId = null;
      paintHoverHighlight(null);
      publishPinHover(null, 0, 0);
    }

    /**
     * Follow the pointer over painted passages.
     *
     * The bar appears after a short dwell and survives a short grace period — the same shape
     * the cards use. Crossing a paragraph on the way somewhere else must not flash a bar, and
     * moving from the text onto the bar must not dismiss it. A click (no drag) reveals the
     * passage's card in the panel; a drag stays a text selection.
     */
    function startPinHover() {
      const doc = document;
      const overOwnUi = (target) => Boolean(target?.closest?.('[data-dsh-pins],.dsh-pins-bar'));

      const run = () => {
        pinHoverState.frame = 0;
        const event = pinHoverState.lastEvent;
        if (!event) return;
        // The pointer layer is optional: with it off, moving the mouse does nothing at all.
        if (!pinHoverOn) {
          clearPinHover();
          return;
        }
        if (markerState.ranges.size === 0) {
          clearPinHover();
          return;
        }
        // The pointer is on the bar itself: keep the bar open, or it would vanish the moment
        // the user reaches for it.
        if (overOwnUi(event.target)) return;
        const selection = doc.getSelection();
        if (selection && !selection.isCollapsed) {
          clearPinHover();
          return;
        }
        const pinId = pinAtPoint(event.clientX, event.clientY);
        if (pinId === null) {
          if (pinHoverState.pinId !== null && pinHoverState.graceTimer === 0) {
            pinHoverState.graceTimer = window.setTimeout(() => {
              pinHoverState.graceTimer = 0;
              clearPinHover();
            }, PIN_HOVER_GRACE);
          }
          return;
        }
        window.clearTimeout(pinHoverState.graceTimer);
        pinHoverState.graceTimer = 0;
        if (pinId === pinHoverState.pinId) return;
        window.clearTimeout(pinHoverState.dwellTimer);
        const x = event.clientX;
        const y = event.clientY;
        pinHoverState.dwellTimer = window.setTimeout(() => {
          pinHoverState.dwellTimer = 0;
          pinHoverState.pinId = pinId;
          pinHoverState.x = x;
          pinHoverState.y = y;
          paintHoverHighlight(pinId);
          publishPinHover(pinId, x, y);
        }, PIN_HOVER_DWELL);
      };

      const onMove = (event) => {
        if (!pinHoverOn) return;
        // A one-pixel wiggle cannot change which passage is under the pointer, and a hidden
        // page has nothing to paint. Two number comparisons keep the frame scheduler untouched
        // for most pointer movement.
        if (document.hidden === true) return;
        const previous = pinHoverState.lastEvent;
        if (
          previous !== null &&
          Math.abs(previous.clientX - event.clientX) < 2 &&
          Math.abs(previous.clientY - event.clientY) < 2
        ) {
          return;
        }
        pinHoverState.lastEvent = event;
        if (pinHoverState.frame !== 0) return;
        pinHoverState.frame = window.requestAnimationFrame(run);
      };
      const onScroll = () => clearPinHover();
      const onDown = (event) => {
        pinHoverState.down = { x: event.clientX, y: event.clientY, target: event.target };
      };
      const onUp = (event) => {
        const start = pinHoverState.down;
        pinHoverState.down = null;
        if (!start) return;
        // A drag is a selection, not a click: only a still pointer reveals the card.
        if (Math.abs(event.clientX - start.x) > 4 || Math.abs(event.clientY - start.y) > 4) return;
        if (overOwnUi(event.target)) return;
        if (event.target?.closest?.('a,button,input,textarea,select')) return;
        const selection = doc.getSelection();
        if (selection && !selection.isCollapsed) return;
        const pinId = pinAtPoint(event.clientX, event.clientY);
        if (pinId !== null) {
          console.info('[dsh-pins] 点击标记 → 定位卡片', pinId);
          PINS_EVENTS.dispatchEvent(new CustomEvent('chip-reveal', { detail: { pinId } }));
        }
      };

      doc.addEventListener('mousemove', onMove, { passive: true });
      doc.addEventListener('scroll', onScroll, true);
      doc.addEventListener('pointerdown', onDown, true);
      doc.addEventListener('pointerup', onUp, true);
      return () => {
        doc.removeEventListener('mousemove', onMove, { passive: true });
        doc.removeEventListener('scroll', onScroll, true);
        doc.removeEventListener('pointerdown', onDown, true);
        doc.removeEventListener('pointerup', onUp, true);
        window.cancelAnimationFrame(pinHoverState.frame);
        clearPinHover();
        paintHoverHighlight(null);
      };
    }

    //#endregion

    function startMarkerWatch() {

      try {
        markerState.observer = new MutationObserver((records) => {
          // Our own `<mark>` wrappers are mutations too. Without this pass they would
          // be read as document changes, schedule another pass, and that pass would
          // unwrap and re-wrap — a self-sustaining loop measured at hundreds of DOM
          // changes per second in browsers without the Custom Highlight API.
          let foreign = false;
          for (const record of records) {
            if (record.target?.nodeType === 1 && record.target.hasAttribute?.('data-dsh-pins-mark')) continue;
            const added = record.addedNodes ?? [];
            const removed = record.removedNodes ?? [];
            const onlyOurs =
              [...added, ...removed].length > 0 &&
              [...added, ...removed].every(
                (node) => node.nodeType === 1 && node.hasAttribute?.('data-dsh-pins-mark'),
              );
            if (onlyOurs) continue;
            foreign = true;
            break;
          }
          if (!foreign) return;

          // Only an edit that touches a row we indexed can invalidate anything.
          // React re-renders the frame constantly (composer state, streaming
          // tokens, scroll affordances), and treating all of it as a change made
          // every pass rebuild the whole conversation's indexes.
          let touched = false;
          outer: for (const record of records) {
            const node = record.target;
            const row = node?.nodeType === 1 ? node : node?.parentElement;
            if (!row) continue;
            if (markerState.indexCache.has(row)) {
              markerState.indexCache.delete(row);
              dropLocatedFor(row);
              touched = true;
              continue;
            }
            const owner = row.closest?.('[data-chat-flow-key],[data-chat-anchor-key]');
            if (owner && markerState.indexCache.has(owner)) {
              markerState.indexCache.delete(owner);
              dropLocatedFor(owner);
              touched = true;
              continue;
            }
            // A row that is not cached yet may still be a newly mounted message.
            if (record.addedNodes?.length > 0) {
              for (const added of record.addedNodes) {
                const element = added.nodeType === 1 ? added : added.parentElement;
                if (element?.closest?.('[data-chat-flow-key],[data-chat-anchor-key]')) {
                  touched = true;
                  break outer;
                }
              }
            }
          }
          if (touched) scheduleMarkers(true);
        });
        markerState.observer.observe(document.body, { childList: true, subtree: true, characterData: true });
      } catch (error) {
        console.error('[dsh-pins] 无法监听对话变化，标记只在固定时刷新', error);
      }
      return () => {
        try {
          markerState.observer?.disconnect();
        } catch {
          /* already gone */
        }
        markerState.observer = null;
        if (markerState.refreshTimer !== null) {
          window.clearTimeout(markerState.refreshTimer);
          markerState.refreshTimer = null;
        }
        unwrapMarks();
        try {
          globalThis.CSS?.highlights?.delete('dsh-pins-mark');
          globalThis.CSS?.highlights?.delete('dsh-pins-flash');
        } catch {
          /* the registry is optional */
        }
      };
    }

    //#endregion

    /**
     * Find the rendered flow item for one anchor key, if it is currently mounted.
     *
     * Matches `data-chat-anchor-key` as well as `data-chat-flow-key`: the two
     * differ only for grouped rows, and the anchor attribute is the one the
     * Conversation's own jump logic reads.
     */
    function findFlowRow(flowKey, options) {
      if (typeof flowKey !== 'string' || flowKey === '') return null;
      const includeHidden = options?.includeHidden === true;
      try {
        for (const candidate of document.querySelectorAll('[data-chat-flow-key],[data-chat-anchor-key]')) {
          if (
            candidate.getAttribute('data-chat-flow-key') === flowKey ||
            candidate.getAttribute('data-chat-anchor-key') === flowKey
          ) {
            // A folded row is mounted but not shown. "Found" must mean "visible" for anyone who
            // is going to scroll to it; the jump path asks for hidden rows explicitly so it can
            // open the fold first.
            if (!includeHidden && candidate.closest('[hidden]')) continue;
            return candidate;
          }
        }
      } catch {
        return null;
      }
      return null;
    }

    /**
     * The row for one pin, with a fallback that does not depend on the key format.
     *
     * The anchor key is an undocumented engine string, and the whole anchoring scheme
     * rests on it. That is acceptable as the primary path — it is exact and cheap — but
     * not as the only one: the placement recorded when the passage was pinned (its turn
     * plus its ordinal among that turn's rows) survives the key being renamed, and it is
     * the same fact the ordering already relies on. The fallback is only consulted when
     * the key lookup misses inside a turn that *is* loaded, so it cannot send a jump to
     * an unrelated row in a different turn.
     *
     * @returns `{ row, via }` with `via` naming which anchor answered.
     */
    function resolveRow(pin, options) {
      const byKey = findFlowRow(pin?.anchor?.flowKey, options);
      if (byKey) return { row: byKey, via: 'key' };
      const turn = pin?.anchor?.turn;
      const order = pin?.anchor?.msgOrder;
      if (!Number.isFinite(turn) || !Number.isFinite(order)) return { row: null, via: 'none' };
      try {
        const rows = [...document.querySelectorAll('[data-chat-flow-key][data-chat-turn]')].filter(
          (row) => Number(row.getAttribute('data-chat-turn')) === turn,
        );
        // Only inside a turn that has rows on screen: an unloaded turn needs paging, which
        // the caller does by seq, not by counting.
        if (rows.length === 0) return { row: null, via: 'none' };
        const row = rows[order] ?? null;
        if (row) console.warn('[dsh-pins] 锚点 key 没有命中，改按位置定位', { turn, order });
        return { row, via: row ? 'placement' : 'none' };
      } catch {
        return { row: null, via: 'none' };
      }
    }

    /**
     * The conversation's own scrollport; the frame is `overflow:hidden`, so this is the
     * only thing that scrolls.
     *
     * The attribute is the contract, but a renamed attribute must degrade rather than
     * break, so there is a heuristic behind it. The heuristic excludes this plugin's own
     * panel: an expanded card makes the panel's list the tallest scrollable element on
     * the page, and picking it would scroll the right column while claiming to move the
     * conversation.
     */
    function findScroller() {
      const fromAttribute = document.querySelector('[data-conversation-scroll]');
      if (fromAttribute) return fromAttribute;
      let best = null;
      for (const element of document.querySelectorAll('div')) {
        if (element.closest('[data-dsh-pins]')) continue;
        if (element.scrollHeight - element.clientHeight < 40) continue;
        if (getComputedStyle(element).overflowY !== 'auto' && getComputedStyle(element).overflowY !== 'scroll') continue;
        if (best === null || element.scrollHeight > best.scrollHeight) best = element;
      }
      return best;
    }

    /**
     * Bring one rendered row into the middle of the conversation's scrollport.
     *
     * Scrolls the scroller rather than calling `scrollIntoView`: the app frame is
     * `overflow:hidden` and the conversation owns a single scrollport, so letting
     * the browser pick the scroll container lands the row unpredictably.
     *
     * @returns whether the row was found and the scroll was written.
     */
    function scrollToRow(row) {
      const scroller = findScroller();
      if (!scroller) {
        try {
          row.scrollIntoView({ block: 'center' });
          return true;
        } catch {
          return false;
        }
      }
      const offset = row.getBoundingClientRect().top - scroller.getBoundingClientRect().top;
      const target = Math.max(0, scroller.scrollTop + offset - Math.max(0, (scroller.clientHeight - row.clientHeight) / 2));
      try {
        scroller.scrollTo({ top: target, behavior: 'smooth' });
      } catch {
        scroller.scrollTop = target;
      }
      return true;
    }

    /**
     * Bring one located Range into the middle of the conversation's scrollport.
     *
     * This is the precise jump: several pins can share one message, so the text the
     * user clicked is the only useful target. The computed position is clamped to
     * the scrollport's own range, which is what makes a passage near the end of the
     * conversation land at the bottom instead of being pushed up by an impossible
     * "centre" request, and the mirror case at the top.
     *
     * @returns whether the range had a usable box and the scroll was written.
     */
    function scrollToRange(range) {
      if (!range) return false;
      let box = null;
      try {
        box = range.getBoundingClientRect();
      } catch {
        return false;
      }
      // A collapsed or not-yet-laid-out range has no box worth scrolling to.
      if (!box || (box.height === 0 && box.width === 0)) return false;
      const scroller = findScroller();
      if (!scroller) return false;
      const anchorTop = box.top - scroller.getBoundingClientRect().top;
      const target = scroller.scrollTop + anchorTop - Math.max(0, (scroller.clientHeight - box.height) / 2);
      const clamped = Math.max(0, Math.min(target, Math.max(0, scroller.scrollHeight - scroller.clientHeight)));
      try {
        scroller.scrollTo({ top: clamped, behavior: 'smooth' });
      } catch {
        scroller.scrollTop = clamped;
      }
      return true;
    }

    /**
     * How the panel hands the turn-outline projection to the frame-wide code.
     *
     * Paging history needs the `turn/start` seq of the turn a pin lives in, and that
     * mapping only exists as the `turnOutline` projection — which reaches the panel
     * through the slot standard kit (`useProjection`), not through the Cordis
     * context the overlay half holds. The panel registers a resolver here, so a jump
     * started anywhere can page history for a turn number.
     */
    let turnSeqProvider = null;

    function setTurnSeqProvider(provider) {
      turnSeqProvider = provider;
    }

    /**
     * The `turn/start` seq of one pin's turn, when it can be determined.
     *
     * Preference order: what the pin recorded at pin time, then the live projection.
     * A pin from before this existed has no seq, and a projection may legitimately
     * lack the turn (history not loaded), in which case the caller reports that
     * paging is unavailable instead of jumping somewhere wrong.
     */
    function resolveTurnSeq(pin) {
      const stored = pin?.anchor?.turnSeq;
      if (Number.isFinite(stored) && stored > 0) return stored;
      const turn = pin?.anchor?.turn;
      const sessionId = pin?.anchor?.sessionId;
      if (!Number.isFinite(turn) || turn <= 0 || !sessionId || typeof turnSeqProvider !== 'function') return 0;
      try {
        return turnSeqProvider(sessionId, turn);
      } catch (error) {
        console.error('[dsh-pins] 查询轮次 seq 失败', error);
        return 0;
      }
    }

    /**
     * Ask the Session to page history back through the turn a pin lives in, then
     * give the Conversation a moment to mount the row.
     *
     * Best-effort by design: the jump API that would await this is not exported to
     * plugins, so a message outside the loaded window may still need one manual
     * scroll upward. The caller reports that outcome instead of pinning a guess.
     */
    function pageHistoryFor(pin, context) {
      const seq = resolveTurnSeq(pin);
      const sessionId = pin?.anchor?.sessionId;
      if (!Number.isFinite(seq) || seq <= 0 || !sessionId) return Promise.resolve(false);
      try {
        const binding = context?.get?.('sessions')?.binding?.(sessionId);
        const session = binding?.session;
        if (session && typeof session.loadThrough === 'function') {
          return Promise.resolve()
            .then(() => session.loadThrough(seq))
            .then(
              () => true,
              () => false,
            );
        }
      } catch {
        /* the session controller may not expose this Session; the caller reports it */
      }
      return Promise.resolve(false);
    }

    /**
     * Open the host's folded ancestors of one node.
     *
     * Folding sets hidden="until-found" and the host listens for `beforematch` on that element
     * (its own reveal callback opens the group). The browser fires the same event for find-in-page,
     * so a plugin may send it; nothing is forced open behind the user's back unless they clicked.
     *
     * @returns whether anything was folded, i.e. whether the caller has to wait a frame.
     */
    function revealHidden(target) {
      const node = target?.commonAncestorContainer ?? target ?? null;
      let element = node?.nodeType === 1 ? node : node?.parentElement ?? null;
      let found = false;
      while (element) {
        if (element.getAttribute?.('hidden') === 'until-found') {
          try {
            element.dispatchEvent(new Event('beforematch'));
          } catch {
            /* a DOM that refuses the event is not a reason to fail the jump */
          }
          found = true;
        }
        element = element.parentElement;
      }
      return found;
    }

    /** Bumped by every jump, and by any user gesture that means "I moved on". */
    let jumpGeneration = 0;

    /**
     * Stop an in-flight jump retry chain when the user takes over.
     *
     * Paging history and searching for the row takes frames; scrolling or typing during that time
     * means the user is no longer waiting for this jump. The wheel/touch/key events are for the
     * user only — a scroll we cause ourselves happens after the chain has already finished.
     *
     * @returns a function that removes the listeners.
     */
    function armJumpCancel(generation) {
      const cleanup = () => {
        window.removeEventListener('wheel', cancel);
        window.removeEventListener('touchmove', cancel);
        window.removeEventListener('keydown', cancel);
      };
      function cancel() {
        if (generation === jumpGeneration) jumpGeneration += 1;
        cleanup();
      }
      window.addEventListener('wheel', cancel, { passive: true });
      window.addEventListener('touchmove', cancel, { passive: true });
      window.addEventListener('keydown', cancel);
      return cleanup;
    }

    /**
     * Scroll a pinned passage back into view and mark it.
     *
     * The passage — not its message — is what gets centred. One message may hold
     * several pins, and centring the message would send every one of them to the
     * same middling position and leave the user hunting for the words they clicked.
     * When the passage cannot be located, the message is centred instead, which is
     * still the honest answer.
     *
     * @returns `'exact'` when the quote was re-anchored inside the message,
     *   `'message'` when only the message could be located, `'missing'` when the
     *   message is not in the loaded window.
     */
    function jumpToPin(pin, context) {
      clearPulse();
      const flowKey = pin?.anchor?.flowKey;
      if (typeof flowKey !== 'string' || flowKey === '') return 'missing';

      let resolved = resolveRow(pin);
      if (!resolved.row) {
        // The row may be mounted but folded. Looking again with hidden rows allowed is what turns
        // "cannot jump" into "open the fold and go there".
        const folded = resolveRow(pin, { includeHidden: true });
        if (folded.row) resolved = folded;
      }
      const row = resolved.row;
      if (!row) {
        // Not mounted: it may be below the loaded window (history paginates
        // upwards) or inside a collapsed process disclosure. Page once and try
        // again on the next frames rather than reporting failure immediately.
        const generation = ++jumpGeneration;
        const stopWatching = armJumpCancel(generation);
        void pageHistoryFor(pin, context).then((paged) => {
          if (!paged || generation !== jumpGeneration) {
            stopWatching();
            return;
          }
          let frames = 0;
          const retry = () => {
            if (generation !== jumpGeneration) {
              stopWatching();
              return;
            }
            frames += 1;
            const late = resolveRow(pin, { includeHidden: true }).row;
            if (late) {
              stopWatching();
              const lateLocated = locateQuote(late, pin);
              if (lateLocated.range && scrollToRange(lateLocated.range)) flashRange(lateLocated.range);
              else scrollToRow(late);
              // A retry that succeeds is still a jump the user asked for: mark it like one.
              late.setAttribute('data-dsh-pins-flash', '');
              window.setTimeout(() => late.removeAttribute('data-dsh-pins-flash'), 2000);
              return;
            }
            if (frames < 120) window.requestAnimationFrame(retry);
            else stopWatching();
          };
          window.requestAnimationFrame(retry);
        });
        return 'missing';
      }

      const located = locateQuote(row, pin);
      // Reveal before scrolling: the passage (or the row itself) can be folded, and a range inside
      // a still-hidden element has no layout to scroll to. The host commits the un-fold in an
      // effect, so the scroll and the flash happen on a later frame — a few, if needed.
      if (revealHidden(located.range ?? row)) {
        let tries = 3;
        const settle = () => {
          window.requestAnimationFrame(() => {
            const again = locateQuote(row, pin);
            const scrolled = again.range ? scrollToRange(again.range) : false;
            if (!scrolled && tries > 0) {
              tries -= 1;
              settle();
              return;
            }
            if (scrolled) flashRange(again.range);
            else scrollToRow(row);
            row.setAttribute('data-dsh-pins-flash', '');
            window.setTimeout(() => row.removeAttribute('data-dsh-pins-flash'), 2000);
          });
        };
        settle();
        return located.range ? located.verdict : 'message';
      }

      if (!(located.range && scrollToRange(located.range))) scrollToRow(row);
      row.setAttribute('data-dsh-pins-flash', '');
      if (located.range) flashRange(located.range);
      window.setTimeout(() => row.removeAttribute('data-dsh-pins-flash'), 2000);
      return located.range ? located.verdict : 'message';
    }

    //#endregion

    //#region styles

    function registerStyles() {
      const css = `
/* Every selector below is scoped to a class this plugin alone uses. No layout
   rule keys off a data attribute: attribute selectors here once collided with
   the host's own overlay rules and with each other, which made the floating bar
   lay itself out as a column and cover the frame.

   Tokens: every colour, radius, type size and shadow below comes from the host
   theme, checked against @deepseek-ai/dsh-client-ui-theme for DSH 0.2.1-rc.2.
   A token that does not exist fails silently, so none are invented here. The
   plugin's own custom properties are prefixed --dsh-pins- and never hold a
   colour, so a theme switch cannot miss them. */

/* One transition vocabulary for everything clickable, so hover and focus move at
   the same speed instead of each control inventing its own. */
.dsh-pins-bar button,.dsh-pins-root button,.dsh-pins-root .tag,.dsh-pins-entry,.dsh-pins-return{
  transition:background-color 140ms cubic-bezier(0,0,.2,1),color 140ms cubic-bezier(0,0,.2,1),
    border-color 140ms cubic-bezier(0,0,.2,1),box-shadow 140ms cubic-bezier(0,0,.2,1)}

.dsh-pins-bar{position:fixed;z-index:30;display:inline-flex;flex-flow:row wrap;align-content:center;
  align-items:center;justify-content:center;gap:2px;row-gap:3px;
  width:auto;max-width:min(400px, calc(100vw - 24px));height:auto;padding:4px;
  border:1px solid var(--dsw-alias-border-l2);border-radius:var(--dsw-radius-md);
  background:var(--dsw-alias-bg-overlay);box-shadow:var(--dsw-elevation-prominent);
  font-size:var(--dsw-font-xxs-12-font-size,12px);color:var(--dsw-alias-label-primary);
  user-select:none;font-family:inherit;line-height:1;pointer-events:auto}
.dsh-pins-bar button{display:inline-flex;align-items:center;height:26px;padding:0 9px;border:none;
  border-radius:var(--dsw-radius-sm);background:transparent;color:var(--dsw-alias-label-secondary);
  font:inherit;line-height:1;cursor:pointer;white-space:nowrap}
.dsh-pins-bar button:hover{background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-primary)}
/* The primary action is the host's own primary button, not a coloured label: the
   filled surface is what makes "pin this" the obvious click in a six-button bar. */
.dsh-pins-bar button[data-primary]{background:var(--dsw-alias-button-primary-fill);
  color:var(--dsw-alias-label-primary-foreground);font-weight:500}
.dsh-pins-bar button[data-primary]:hover{background:var(--dsw-alias-button-primary-hover);
  color:var(--dsw-alias-label-primary-foreground)}
/* The tag button stays lit while its box is open, so the extra control has a visible owner. */
.dsh-pins-bar button[data-on]{background:color-mix(in srgb,var(--dsw-alias-brand-primary) 12%,transparent);
  color:var(--dsw-alias-label-primary)}
.dsh-pins-bar .sep{width:1px;height:16px;margin:0 3px;background:var(--dsw-alias-border-l2);flex:none}
.dsh-pins-bar input{width:104px;height:26px;padding:0 8px;border:1px solid var(--dsw-alias-border-l2);
  border-radius:var(--dsw-radius-sm);background:var(--dsw-alias-bg-base);color:var(--dsw-alias-label-primary);
  font:inherit;outline:none;transition:border-color 140ms cubic-bezier(0,0,.2,1)}
.dsh-pins-bar input:focus{border-color:var(--dsw-alias-brand-primary)}
.dsh-pins-bar input::placeholder{color:var(--dsw-alias-label-tertiary)}

.dsh-pins-root{display:flex;flex-direction:column;height:100%;min-height:0;
  font-size:var(--dsw-font-xxs-12-font-size,12px);color:var(--dsw-alias-label-primary);font-family:inherit;
  background:var(--dsw-specific-sidebar-fill,transparent)}
.dsh-pins-root .hd{display:flex;flex-direction:column;gap:8px;padding:10px 12px 9px;
  border-bottom:1px solid var(--dsw-alias-border-l1);max-height:70vh;max-height:70cqh;
  overflow-y:auto;overscroll-behavior:contain}
.dsh-pins-root .tabs{display:flex;gap:3px;padding:3px;border-radius:var(--dsw-radius-md);
  background:var(--dsw-alias-bg-layer-2);border:1px solid var(--dsw-alias-border-l1)}
.dsh-pins-root .tabs button{position:relative;flex:1;height:28px;display:inline-flex;align-items:center;justify-content:center;
  box-sizing:border-box;border:1px solid transparent;border-radius:var(--dsw-radius-sm);background:transparent;
  color:var(--dsw-alias-label-secondary);font:inherit;cursor:pointer;
  transition:background 140ms ease,color 140ms ease,border-color 140ms ease,box-shadow 140ms ease}
.dsh-pins-root .tabs button:hover{color:var(--dsw-alias-label-primary);
  background:color-mix(in srgb,var(--dsw-alias-bg-overlay) 60%,transparent)}
.dsh-pins-root .tabs button:focus-visible{outline:none;
  box-shadow:0 0 0 2px var(--dsw-alias-bg-layer-1),0 0 0 4px var(--dsw-focus-ring-color,var(--dsw-alias-state-business-primary))}
/* 选中段：淡蓝底 + 蓝边框 + 下方 2px 蓝条。品牌色在本主题里是黑白，选中感全靠这条蓝。 */
.dsh-pins-root .tabs button[data-on]{background:color-mix(in srgb,var(--dsw-alias-state-business-primary) 10%,var(--dsw-alias-bg-overlay));
  border-color:color-mix(in srgb,var(--dsw-alias-state-business-primary) 40%,var(--dsw-alias-border-l2));
  color:var(--dsw-alias-label-primary);font:var(--dsw-font-xxs-strong-12);box-shadow:var(--dsw-elevation-soft)}
.dsh-pins-root .tabs button[data-on]::after{content:'';position:absolute;left:50%;bottom:3px;width:14px;height:2px;
  border-radius:2px;background:var(--dsw-alias-state-business-primary);transform:translateX(-50%)}
.dsh-pins-root .search{display:flex;align-items:center;gap:6px}
.dsh-pins-root .search input{flex:1;min-width:0;height:28px;padding:0 10px;
  border:1px solid var(--dsw-alias-border-l2);border-radius:var(--dsw-radius-sm);
  background:var(--dsw-alias-bg-base);color:var(--dsw-alias-label-primary);font:inherit;outline:none;
  transition:border-color 140ms cubic-bezier(0,0,.2,1),box-shadow 140ms cubic-bezier(0,0,.2,1)}
.dsh-pins-root .search input:focus{border-color:var(--dsw-alias-state-business-primary);
  box-shadow:0 0 0 3px color-mix(in srgb,var(--dsw-alias-state-business-primary) 14%,transparent)}
.dsh-pins-root .search input::placeholder{color:var(--dsw-alias-label-tertiary)}
.dsh-pins-root .search .clear{width:24px;height:24px;flex:none;display:inline-flex;align-items:center;
  justify-content:center;border:none;border-radius:var(--dsw-radius-sm);background:transparent;
  color:var(--dsw-alias-label-tertiary);font:inherit;font-size:var(--dsw-font-xxxs-11-font-size,11px);
  line-height:1;cursor:pointer}
.dsh-pins-root .search .clear:hover{background:var(--dsw-alias-interactive-bg-hover);
  color:var(--dsw-alias-label-primary)}
.dsh-pins-root .count{font-size:var(--dsw-font-xxxs-11-font-size,11px);color:var(--dsw-alias-label-tertiary);
  white-space:nowrap;font-variant-numeric:tabular-nums}
/* The header's action row: order switch and export, one compact row so the panel keeps
   its scarce vertical space for the pins themselves. */
.dsh-pins-root .tools{display:flex;gap:6px;flex-wrap:wrap}
.dsh-pins-root .tool{display:inline-flex;align-items:center;gap:5px;height:26px;padding:0 9px;
  border:1px solid var(--dsw-alias-border-l2);border-radius:var(--dsw-radius-sm);background:transparent;
  color:var(--dsw-alias-label-secondary);font:inherit;font-size:var(--dsw-font-xxs-12-font-size,12px);
  line-height:1;cursor:pointer}
.dsh-pins-root .tool:hover{background:var(--dsw-alias-interactive-bg-hover);
  color:var(--dsw-alias-label-primary);border-color:var(--dsw-alias-border-l2)}
.dsh-pins-root .tool-icon{color:var(--dsw-alias-label-tertiary);
  font-size:var(--dsw-font-xxs-12-font-size,12px);line-height:1}
.dsh-pins-root .tool.is-danger{color:var(--dsw-alias-state-error-primary);
  border-color:color-mix(in srgb,var(--dsw-alias-state-error-primary) 35%,var(--dsw-alias-border-l2))}
.dsh-pins-root .tool.is-danger:hover{color:var(--dsw-alias-state-error-primary);
  background:color-mix(in srgb,var(--dsw-alias-state-error-primary) 9%,transparent);
  border-color:color-mix(in srgb,var(--dsw-alias-state-error-primary) 55%,var(--dsw-alias-border-l2))}
.dsh-pins-root .tool:disabled{opacity:.45;cursor:default}
.dsh-pins-root .tool:disabled:hover{background:transparent;color:var(--dsw-alias-label-secondary);
  border-color:var(--dsw-alias-border-l2)}
/* 总结视图只有一条动作行：左侧「新建总结」（淡蓝主按钮），右侧条数。 */
.dsh-pins-root .tools.summary-tools{display:flex;align-items:center;gap:8px;margin:0 0 6px}
.dsh-pins-root .tools.summary-tools .count{margin-left:auto}
.dsh-pins-root .tool.is-accent{border-color:color-mix(in srgb,var(--dsw-alias-state-business-primary) 35%,var(--dsw-alias-border-l2));
  background:color-mix(in srgb,var(--dsw-alias-state-business-primary) 7%,transparent);
  color:var(--dsw-alias-label-primary)}
.dsh-pins-root .tool.is-accent:hover{border-color:color-mix(in srgb,var(--dsw-alias-state-business-primary) 55%,var(--dsw-alias-border-l2));
  background:color-mix(in srgb,var(--dsw-alias-state-business-primary) 12%,transparent)}
/* A query container so the expanded cap can be a share of the LIST viewport rather
   than of the window: the right column is often shorter than the window, and viewport
   units would then allow a card taller than the list itself. */
.dsh-pins-root .scroll{flex:1;min-height:0;overflow-y:auto;overscroll-behavior:contain;padding:0 8px 8px;
  container-type:size;scrollbar-width:thin;scrollbar-color:var(--dsw-alias-scrollbar-bg-l2) transparent}
.dsh-pins-root .scroll>.group-block:first-child,
.dsh-pins-root .scroll>.dsh-pins-card:first-child,
.dsh-pins-root .scroll>.summary-card:first-child{margin-top:8px}
/* 一个对话一节：标题是节顶的一条通栏，左右与顶部都撑满（由节的圆角裁切），下面是卡片区。
   不做粘性覆盖——覆盖层透出的问题来自半透明 hover 与内边距，通栏标题不需要覆盖任何东西。
   当前对话用蓝条 + 蓝色描边标出。 */
.dsh-pins-root .group-block{position:relative;display:flex;flex-direction:column;margin:0 0 10px;padding:0;
  border:1px solid var(--dsw-alias-border-l1);border-radius:var(--dsw-radius-md);
  background:var(--dsw-alias-bg-layer-1);overflow:clip}
.dsh-pins-root .group-block[data-parity="1"]{background:color-mix(in srgb,var(--dsw-alias-bg-layer-2) 72%,var(--dsw-alias-bg-layer-1))}
.dsh-pins-root .group-block[data-current]{border-color:color-mix(in srgb,var(--dsw-alias-state-business-primary) 30%,var(--dsw-alias-border-l1))}
.dsh-pins-root .group-block>.group{position:sticky;top:0;z-index:3;display:flex;align-items:center;gap:6px;
  white-space:normal;cursor:pointer;margin:0;padding:8px 10px;
  border:0;border-bottom:1px solid var(--dsw-alias-border-l1);
  border-radius:0;
  background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-secondary);
  transition:color 140ms ease}
.dsh-pins-root .group-block[data-parity="1"]>.group{background:var(--dsw-alias-bg-overlay)}
.dsh-pins-root .group-block[data-current]>.group{background:color-mix(in srgb,var(--dsw-alias-state-business-primary) 7%,var(--dsw-alias-bg-overlay));
  border-bottom-color:color-mix(in srgb,var(--dsw-alias-state-business-primary) 22%,var(--dsw-alias-border-l1))}
.dsh-pins-root .group-block>.group:hover{color:var(--dsw-alias-label-primary)}
.dsh-pins-root .group-block>.group:focus-visible{outline:none;
  box-shadow:inset 0 0 0 2px color-mix(in srgb,var(--dsw-alias-state-business-primary) 45%,transparent)}
.dsh-pins-root .group-mark{flex:none;width:3px;height:14px;border-radius:2px;background:var(--dsw-alias-border-l2)}
.dsh-pins-root .group-block[data-current] .group-mark{background:var(--dsw-alias-state-business-primary)}
.dsh-pins-root .group-fold{flex:none;width:16px;height:16px;display:inline-flex;align-items:center;justify-content:center;
  color:var(--dsw-alias-label-tertiary);font-size:var(--dsw-font-xxxs-11-font-size,11px);line-height:1;
  transition:color 140ms ease}
.dsh-pins-root .group-block>.group:hover .group-fold{color:var(--dsw-alias-label-primary)}
.dsh-pins-root .group-name{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;
  color:var(--dsw-alias-label-primary);font-weight:600;font-size:var(--dsw-font-xxs-12-font-size,12px)}
.dsh-pins-root .group-count{flex:none;padding:0 7px;border-radius:999px;line-height:16px;
  background:var(--dsw-alias-bg-layer-1);border:1px solid var(--dsw-alias-border-l2);
  color:var(--dsw-alias-label-secondary);font-weight:500;font-size:var(--dsw-font-xxxs-11-font-size,11px);
  font-variant-numeric:tabular-nums}
/* 每个会话标题上的全选复选框：和卡片里的勾选框同款 18px。全选=✓，部分=–。 */
.dsh-pins-root .group-pick{flex:none;display:inline-flex;align-items:center;justify-content:center;
  width:18px;height:18px;padding:0;box-sizing:border-box;border-radius:var(--dsw-radius-sm);
  border:1px solid var(--dsw-alias-border-l2);background:var(--dsw-alias-bg-layer-1);
  color:var(--dsw-alias-state-business-primary);font:inherit;
  font-size:var(--dsw-font-xxs-12-font-size,12px);font-weight:600;line-height:1;cursor:pointer;
  transition:border-color 140ms ease,background 140ms ease}
.dsh-pins-root .group-pick:hover{border-color:var(--dsw-alias-state-business-primary)}
.dsh-pins-root .group-pick:focus-visible{outline:none;
  box-shadow:0 0 0 2px color-mix(in srgb,var(--dsw-alias-state-business-primary) 45%,transparent)}
.dsh-pins-root .group-pick[data-on],.dsh-pins-root .group-pick[data-partial]{
  background:color-mix(in srgb,var(--dsw-alias-state-business-primary) 20%,transparent);
  border-color:var(--dsw-alias-state-business-primary)}
.dsh-pins-root .group-why{flex:none;padding:1px 6px;border-radius:999px;
  background:var(--dsw-alias-interactive-bg-hover-solid);color:var(--dsw-alias-label-tertiary);
  font-size:var(--dsw-font-xxxs-11-font-size,11px);font-weight:400;line-height:16px}
.dsh-pins-root .group-body{display:flex;flex-direction:column;padding:8px}
/* 收起时让标题盒自己就是整个收起块：节的边框与底色让位，标题补上边框与圆角。
   这样"标题高度"和"收起后的整块高度"是同一个盒子，不会有 1~2px 的缝。 */
.dsh-pins-root .group-block.is-folded{border:0;background:transparent}
.dsh-pins-root .group-block.is-folded>.group{border:1px solid var(--dsw-alias-border-l1);
  border-radius:var(--dsw-radius-md);background:var(--dsw-alias-bg-layer-2)}
.dsh-pins-root .group-block.is-folded[data-parity="1"]>.group{background:var(--dsw-alias-bg-overlay)}
.dsh-pins-root .group-block.is-folded[data-current]>.group{
  border-color:color-mix(in srgb,var(--dsw-alias-state-business-primary) 30%,var(--dsw-alias-border-l2));
  background:color-mix(in srgb,var(--dsw-alias-state-business-primary) 7%,var(--dsw-alias-bg-overlay))}
.dsh-pins-root .group-body>.dsh-pins-card:last-child{margin-bottom:0}
.dsh-pins-root .group-block.is-pulse{animation:dsh-pins-group-pulse 1.4s ease-out}
@keyframes dsh-pins-group-pulse{
  0%{box-shadow:0 0 0 2px color-mix(in srgb,var(--dsw-alias-state-business-primary) 45%,transparent)}
  100%{box-shadow:0 0 0 2px transparent}}
/* One card, when a chip in the composer asked for the passage it was made from. */
.dsh-pins-root .dsh-pins-card.is-pulse{animation:dsh-pins-card-pulse 1.6s ease-out}
/* A pin that was just created flashes once where it landed: the confirmation belongs
   on the card that appeared, not only in the toast that says it happened. */
.dsh-pins-card.is-fresh{animation:dsh-pins-card-pulse 1.2s cubic-bezier(.215,.61,.355,1)}
@keyframes dsh-pins-card-pulse{
  0%{border-color:var(--dsw-alias-brand-primary);
    background:color-mix(in srgb,var(--dsw-alias-brand-primary) 16%,transparent)}
  100%{border-color:var(--dsw-alias-border-l1);background:var(--dsw-alias-bg-layer-1)}}
/* Name hits: conversations the search matched, kept visually distinct from pin cards. */
.dsh-pins-root .namehits{display:flex;flex-direction:column;gap:3px;margin:0 6px 10px;padding:8px;
  border:1px dashed var(--dsw-alias-border-l2);border-radius:var(--dsw-radius-md)}
.dsh-pins-root .namehits-head{font-size:var(--dsw-font-xxxs-11-font-size,11px);
  color:var(--dsw-alias-label-tertiary)}
.dsh-pins-root .namehit{display:flex;align-items:center;gap:6px;min-width:0;padding:5px 6px;border:none;
  border-radius:var(--dsw-radius-sm);background:transparent;color:var(--dsw-alias-label-primary);
  font:inherit;font-size:var(--dsw-font-xxs-12-font-size,12px);text-align:left;cursor:pointer}
.dsh-pins-root .namehit:hover{background:var(--dsw-alias-interactive-bg-hover)}
.dsh-pins-root .namehit-tag{flex:none;padding:1px 6px;border-radius:999px;
  background:var(--dsw-alias-interactive-bg-hover-solid);color:var(--dsw-alias-label-secondary);
  font-size:var(--dsw-font-xxxs-11-font-size,11px);line-height:16px}
.dsh-pins-root .namehit-text{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
/* Body text follows the host's small type scale plus the reader's content-size delta,
   so zooming the conversation text keeps the pins legible at the same rate. The two
   line heights are declared once on the card and every clamp below derives from them:
   a clamp that repeats a hard-coded 17px would drift the moment the scale changes. */
.dsh-pins-card{position:relative;box-sizing:border-box;width:100%;margin:0 0 6px;padding:8px 10px;
  border:1px solid var(--dsw-alias-border-l1);border-radius:var(--dsw-radius-md);
  background:var(--dsw-alias-bg-layer-1);text-align:left;font:inherit;color:inherit;cursor:pointer;
  --dsh-pins-txt-line:calc(var(--dsw-font-xxs-12-line-height,18px) + var(--dsh-content-font-delta,0px));
  --dsh-pins-code-line:calc(var(--dsw-font-markdown-code-block-small-line-height,16px) + var(--dsh-code-font-delta,0px));
  /* Lets the open clamp below interpolate between the collapsed three-line length and
     the content's own height; browsers without it still transition between lengths. */
  interpolate-size:allow-keywords;
  transition:background-color 160ms cubic-bezier(0,0,.2,1),border-color 160ms cubic-bezier(0,0,.2,1),
    box-shadow 160ms cubic-bezier(0,0,.2,1)}
.dsh-pins-card:hover{border-color:var(--dsw-alias-border-l2);
  background:var(--dsw-alias-interactive-bg-hover);box-shadow:var(--dsw-elevation-soft)}
/* The group for the conversation on screen is marked, not shouted: the border is the
   brand ink mixed into the ordinary border, so ten cards do not become ten black frames. */
.dsh-pins-card[data-current]{border-color:color-mix(in srgb,var(--dsw-alias-brand-primary) 28%,var(--dsw-alias-border-l2))}
.dsh-pins-card .meta{position:relative;display:flex;align-items:center;gap:6px;margin-bottom:4px;
  font-size:var(--dsw-font-xxxs-11-font-size,11px);line-height:var(--dsw-font-xxxs-11-line-height,14px);
  color:var(--dsw-alias-label-secondary);min-height:18px}
.dsh-pins-card .meta .time{margin-left:auto;flex:none;color:var(--dsw-alias-label-secondary);
  font-variant-numeric:tabular-nums}
.dsh-pins-card .dot{width:6px;height:6px;border-radius:50%;background:var(--dsw-alias-state-idle-primary);flex:none}
.dsh-pins-card[data-kind="user"] .dot{background:var(--dsw-alias-brand-primary)}
.dsh-pins-card .txt{white-space:pre-wrap;overflow-wrap:anywhere;overflow:hidden;
  max-height:calc(3 * var(--dsh-pins-txt-line));
  font-size:var(--dsw-font-xxs-12-font-size,12px);line-height:var(--dsh-pins-txt-line);
  text-wrap:pretty;
  /* The card only changes height here, so this is the one height transition. */
  transition:max-height 240ms cubic-bezier(.22,1,.36,1)}
/* Expanded: the card is the height owner, the text becomes the scrolling window. */
.dsh-pins-card[data-open]{display:flex;flex-direction:column;max-height:min(60cqh, 420px);
  border-color:var(--dsw-alias-border-l2);box-shadow:var(--dsw-elevation-soft)}
.dsh-pins-card[data-open] .txt{flex:1 1 auto;min-height:0;overflow-y:auto;overscroll-behavior:contain;
  cursor:text;
  /* The gutter that keeps the wheel on the list belongs to the CARD, so it is a margin
     here and never padding on the scroller: padding would belong to the scroller and
     the wheel over it would keep scrolling the text. */
  margin-right:16px;scrollbar-width:thin;
  scrollbar-color:var(--dsw-alias-scrollbar-bg-l2) transparent}
/* The open clamp is the content's own height, limited to the same cap the card uses, so
   a four-line note and a forty-line note take the same time to open instead of racing
   to a fixed cap and stopping early. calc-size() is the only way to name "content
   height" as a length; the plain cap above it is the fallback for browsers without it,
   and interpolate-size on the card turns the jump from three lines into a transition.
   The .is-open class owns the specificity: the data-lines clamps below are equally
   specific and later in the sheet, exactly why the old max-height:none lived here. */
.dsh-pins-card[data-open] .txt.is-open{
  max-height:min(60cqh, 420px);
  max-height:calc-size(max-content, min(size, 60cqh, 420px));
  transition-duration:320ms}
.dsh-pins-card[data-open] .tagrow,.dsh-pins-card[data-open] .tags,.dsh-pins-card[data-open] .meta{flex:none}
/* Code keeps its own layout: no collapsing of indentation, monospace metrics. */
.dsh-pins-card .txt-code{font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;
  font-size:var(--dsw-font-markdown-code-block-small-font-size,11px);line-height:var(--dsh-pins-code-line);
  white-space:pre;overflow-x:hidden;
  max-height:calc(3 * var(--dsh-pins-code-line))}
.dsh-pins-card[data-lines="1"] .txt{max-height:calc(1 * var(--dsh-pins-txt-line))}
.dsh-pins-card[data-lines="2"] .txt{max-height:calc(2 * var(--dsh-pins-txt-line))}
.dsh-pins-card[data-lines="1"] .txt-code{max-height:calc(1 * var(--dsh-pins-code-line))}
.dsh-pins-card[data-lines="2"] .txt-code{max-height:calc(2 * var(--dsh-pins-code-line))}
.dsh-pins-card .meta .warn{color:var(--dsw-alias-state-warn-primary)}
.dsh-pins-card .tags{display:flex;flex-wrap:wrap;gap:5px;margin-top:6px}
/* Filter chips: ellipsised, because the row must stay one line and the tooltip
   carries the full name. The tag *manager* deliberately does the opposite. */
.dsh-pins-root .tag{max-width:100%;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;
  padding:2px 8px;border-radius:999px;background:var(--dsw-alias-interactive-bg-hover-solid);
  color:var(--dsw-alias-label-secondary);font:inherit;
  font-size:var(--dsw-font-xxxs-11-font-size,11px);line-height:16px;cursor:pointer}
.dsh-pins-root .tag:hover{background:color-mix(in srgb,var(--dsw-alias-brand-primary) 8%,var(--dsw-alias-interactive-bg-hover-solid));
  color:var(--dsw-alias-label-primary)}
.dsh-pins-root .tag[data-on]{background:var(--dsw-alias-brand-primary);
  color:var(--dsw-alias-label-primary-foreground)}
.dsh-pins-root .tagbar{display:flex;flex-wrap:wrap;align-items:center;gap:6px}
.dsh-pins-root .tagbar-chips{display:flex;flex-wrap:wrap;gap:5px;min-width:0}
.dsh-pins-root .tagbar-clear{flex:none;height:22px;padding:0 9px;border:1px solid var(--dsw-alias-border-l2);
  border-radius:999px;background:transparent;color:var(--dsw-alias-label-secondary);font:inherit;
  font-size:var(--dsw-font-xxxs-11-font-size,11px);line-height:1;cursor:pointer}
.dsh-pins-root .tagbar-clear:hover{color:var(--dsw-alias-label-primary);
  background:var(--dsw-alias-interactive-bg-hover)}

/* Collapsible tag manager: one row per tag, full name, trash beside it. */
.dsh-pins-root .tagmgr{border:1px solid var(--dsw-alias-border-l1);
  border-radius:var(--dsw-radius-md);background:var(--dsw-alias-bg-layer-1)}
.dsh-pins-root .tagmgr-head{display:flex;align-items:center;gap:6px;width:100%;height:28px;padding:0 10px;
  border:none;border-radius:var(--dsw-radius-md);background:transparent;
  color:var(--dsw-alias-label-secondary);font:inherit;
  font-size:var(--dsw-font-xxs-12-font-size,12px);cursor:pointer;text-align:left}
.dsh-pins-root .tagmgr-head:hover{color:var(--dsw-alias-label-primary);
  background:var(--dsw-alias-interactive-bg-hover)}
.dsh-pins-root .tagmgr-head .chev{width:10px;flex:none;color:var(--dsw-alias-label-tertiary);
  font-size:var(--dsw-font-xxxs-11-font-size,11px);line-height:1}
.dsh-pins-root .tagmgr-head .badge{margin-left:auto;padding:0 6px;border-radius:999px;
  background:var(--dsw-alias-interactive-bg-hover-solid);color:var(--dsw-alias-label-tertiary);
  font-size:var(--dsw-font-xxxs-11-font-size,11px);line-height:16px;font-variant-numeric:tabular-nums}
.dsh-pins-root .tagmgr-body{display:flex;flex-direction:column;gap:1px;padding:4px 4px 8px}
/* The panel-level manager is bounded and scrolls on its own. Overflow on a flex
   item also gives it an automatic minimum size of zero, so a long tag list can
   never push the pin list out of reach. The important flag is what re-establishes
   that bound after a drag writes an inline height on the manager root. */
.dsh-pins-root .tagmgr-scroll{overflow-y:auto;overscroll-behavior:contain;
  max-height:var(--dsh-pins-mgr-height, 200px) !important;scrollbar-width:thin;
  scrollbar-color:var(--dsw-alias-scrollbar-bg-l2) transparent}
.dsh-pins-root .tagmgr-resize{display:block;width:100%;height:10px;margin-top:2px;padding:0;border:none;
  background:transparent;cursor:ns-resize;user-select:none;touch-action:none}
.dsh-pins-root .tagmgr-resize::after{content:'';display:block;width:32px;height:3px;margin:0 auto;
  border-radius:999px;background:var(--dsw-alias-border-l2)}
.dsh-pins-root .tagmgr-resize:hover::after{background:var(--dsw-alias-label-tertiary)}
.dsh-pins-root .tagmgr-row{display:flex;align-items:center;gap:6px;min-height:26px;padding:0 6px;
  border-radius:var(--dsw-radius-sm)}
.dsh-pins-root .tagmgr-row:hover{background:var(--dsw-alias-interactive-bg-hover)}
.dsh-pins-root .tagmgr-row[data-active]{background:var(--dsw-alias-interactive-bg-hover-solid)}
.dsh-pins-root .tagmgr-name{flex:1;min-width:0;word-break:break-all;padding:2px 0;text-align:left;
  font-size:var(--dsw-font-xxs-12-font-size,12px);color:var(--dsw-alias-label-primary);
  background:transparent;border:none;font-family:inherit}
.dsh-pins-root .tagmgr-name.filter{cursor:pointer}
.dsh-pins-root .tagmgr-name.filter:hover{color:var(--dsw-alias-brand-primary)}
.dsh-pins-root .tagmgr-count{flex:none;font-size:var(--dsw-font-xxxs-11-font-size,11px);
  color:var(--dsw-alias-label-tertiary);font-variant-numeric:tabular-nums}
.dsh-pins-root .tagmgr-del{flex:none;width:22px;height:22px;display:inline-flex;align-items:center;
  justify-content:center;border:none;border-radius:var(--dsw-radius-sm);background:transparent;
  color:var(--dsw-alias-label-tertiary);font:inherit;font-size:var(--dsw-font-xxxs-11-font-size,11px);
  line-height:1;cursor:pointer}
.dsh-pins-root .tagmgr-del:hover{background:color-mix(in srgb,var(--dsw-alias-state-error-primary) 10%,transparent);
  color:var(--dsw-alias-state-error-primary)}
.dsh-pins-root .tagmgr-hint{padding:4px 4px 0;color:var(--dsw-alias-label-tertiary);
  font-size:var(--dsw-font-xxxs-11-font-size,11px);line-height:1.6}
.dsh-pins-root .tagmgr-empty{padding:4px;color:var(--dsw-alias-label-tertiary);
  font-size:var(--dsw-font-xxs-12-font-size,12px)}

/* The card's tag editor: a line saying how to delete, the chips, then the input on
   a line of its own so no number of tags can push it off the card. */
.dsh-pins-root .tagrow-head{color:var(--dsw-alias-label-tertiary);
  font-size:var(--dsw-font-xxxs-11-font-size,11px);line-height:1.5}
.dsh-pins-root .tagrow-chips{display:flex;flex-wrap:wrap;gap:5px}
.dsh-pins-root .tagrow-chips .tag{border:none;font-family:inherit}
.dsh-pins-card .ops{position:absolute;top:0;right:0;display:none;gap:2px;align-items:center;
  height:100%;padding-left:6px;background:var(--dsw-alias-bg-layer-1);border-radius:var(--dsw-radius-sm)}
.dsh-pins-card:hover .ops,.dsh-pins-card:focus-within .ops{display:flex;background:var(--dsw-alias-bg-layer-2)}
/* An expanded card keeps its controls in place: the passage below it is a jump target,
   so the editor's own entry point must not depend on the pointer staying over the card. */
.dsh-pins-card[data-open] .ops{display:flex;background:var(--dsw-alias-bg-layer-2)}
/* The time is what the actions cover, so it steps aside instead of showing through the
   gaps between buttons. */
.dsh-pins-card:hover .meta .time,.dsh-pins-card:focus-within .meta .time,.dsh-pins-card[data-open] .meta .time{visibility:hidden}
.dsh-pins-card .ops button{width:22px;height:22px;display:inline-flex;align-items:center;justify-content:center;
  border:none;border-radius:var(--dsw-radius-sm);background:transparent;
  color:var(--dsw-alias-label-secondary);font:inherit;
  font-size:var(--dsw-font-xxs-12-font-size,12px);line-height:1;cursor:pointer}
.dsh-pins-card .ops button:hover{color:var(--dsw-alias-label-primary);
  background:var(--dsw-alias-interactive-bg-hover)}
.dsh-pins-card .tagrow{display:flex;flex-direction:column;gap:6px;margin-top:6px}
.dsh-pins-card .tagrow input{width:100%;box-sizing:border-box;height:28px;padding:0 8px;
  border:1px solid var(--dsw-alias-border-l2);border-radius:var(--dsw-radius-sm);
  background:var(--dsw-alias-bg-base);color:var(--dsw-alias-label-primary);font:inherit;outline:none;
  transition:border-color 140ms cubic-bezier(0,0,.2,1),box-shadow 140ms cubic-bezier(0,0,.2,1)}
.dsh-pins-card .tagrow input:focus{border-color:var(--dsw-alias-brand-primary);
  box-shadow:0 0 0 3px color-mix(in srgb,var(--dsw-alias-brand-primary) 12%,transparent)}
/* Tag suggestions. In flow (see TagSuggest): no clipping, no coordinate maths.
   Optical alignment: rows are inset 3px + 6px = 9px so the names line up with the input's
   text (1px border + 8px padding), not with the input's border. */
.dsh-pins-suggest{margin:6px 0 0;padding:3px;border:1px solid var(--dsw-alias-border-l1);
  border-radius:var(--dsw-radius-sm);background:var(--dsw-alias-bg-layer-2);
  box-shadow:var(--dsw-elevation-soft);overflow-y:auto;overscroll-behavior:contain;
  scrollbar-width:thin}
.dsh-pins-bar .dsh-pins-suggest{flex:1 0 100%;background:var(--dsw-alias-bg-overlay)}
.dsh-pins-suggest .row{display:flex;align-items:baseline;gap:4px;min-height:26px;
  box-sizing:border-box;padding:4px 6px;border-radius:var(--dsw-radius-xs);cursor:pointer;
  color:var(--dsw-alias-label-primary);font-size:var(--dsw-font-xxs-12-font-size,12px);
  line-height:18px}
.dsh-pins-suggest .row[aria-selected="true"]{background:var(--dsw-alias-interactive-bg-hover)}
.dsh-pins-suggest .row[data-taken]{color:var(--dsw-alias-label-tertiary);cursor:default}
.dsh-pins-suggest .hash{flex:none;color:var(--dsw-alias-label-tertiary)}
.dsh-pins-suggest .name{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.dsh-pins-suggest .count{flex:none;margin-left:auto;color:var(--dsw-alias-label-tertiary);
  font-variant-numeric:tabular-nums;font-size:var(--dsw-font-xxxs-11-font-size,11px)}
.dsh-pins-create{display:block;width:100%;margin:2px 0 0;padding:4px 9px;box-sizing:border-box;
  border:0;border-top:1px solid var(--dsw-alias-border-l1);background:0 0;text-align:left;
  color:var(--dsw-alias-label-secondary);font:inherit;
  font-size:var(--dsw-font-xxxs-11-font-size,11px);cursor:pointer}
.dsh-pins-create:hover{color:var(--dsw-alias-label-primary)}
.dsh-pins-create:focus-visible{outline:none;
  box-shadow:0 0 0 2px var(--dsw-alias-bg-layer-1),
    0 0 0 4px var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary))}
/* The bar is a wrapped flex row, so the list and the create row take a full line of their
   own rather than being squeezed beside the 104px input. */
.dsh-pins-bar .dsh-pins-create{flex:1 0 100%}
/* The card's tagrow already spaces its children by 6px; the list does not need a second
   gap on top of that. */
.dsh-pins-card .tagrow .dsh-pins-suggest{margin-top:2px}
/* The "new tag" row under the panel's tools. Same input treatment as the card's tag box, so
   the two places that accept a name look like the same control. */
.dsh-pins-newtag{padding:6px 8px 8px}
.dsh-pins-newtag input{width:100%;box-sizing:border-box;height:28px;padding:0 8px;
  border:1px solid var(--dsw-alias-border-l2);border-radius:var(--dsw-radius-sm);
  background:var(--dsw-alias-bg-base);color:var(--dsw-alias-label-primary);font:inherit;
  font-size:var(--dsw-font-xxs-12-font-size,12px);outline:none;
  transition:border-color 140ms cubic-bezier(0,0,.2,1),box-shadow 140ms cubic-bezier(0,0,.2,1)}
.dsh-pins-newtag input:focus{border-color:var(--dsw-alias-brand-primary);
  box-shadow:0 0 0 3px color-mix(in srgb,var(--dsw-alias-brand-primary) 12%,transparent)}
/* Toolbar mode 「只用固定片段的浮条」: hide the host's own selection toolbar.
   visibility, not display — the host measures that surface to place it, and a display:none
   surface measures zero, which would leave it stuck after switching back. */
html[data-dsh-pins-bar-mode="pins"] [data-text-interaction-surface]{visibility:hidden!important;
  pointer-events:none!important}
.dsh-pins-settings .modes{display:flex;flex-direction:column;gap:4px;margin:8px 0}
.dsh-pins-settings .mode{display:block;width:100%;box-sizing:border-box;padding:6px 9px;
  border:1px solid var(--dsw-alias-border-l2);border-radius:var(--dsw-radius-sm);
  background:var(--dsw-alias-bg-base);color:var(--dsw-alias-label-primary);font:inherit;
  font-size:var(--dsw-font-xxs-12-font-size,12px);text-align:left;cursor:pointer;
  transition:border-color 140ms cubic-bezier(0,0,.2,1)}
.dsh-pins-settings .mode[data-on]{border-color:var(--dsw-alias-brand-primary);
  background:var(--dsw-alias-interactive-bg-hover)}
.dsh-pins-settings .hint{margin:6px 0 0;color:var(--dsw-alias-label-tertiary);
  font-size:var(--dsw-font-xxxs-11-font-size,11px);line-height:1.7}
/* Section titles carry their explanation behind an icon: hover for the tooltip, click to pin
   it open. Keeps the controls above the fold. */
/* A group whose Session is not on this machine: readable, not clickable. Warning ink, not a
   red badge — the passages are intact, only the jump is unavailable. */
.dsh-pins-root .group-why.missing{color:var(--dsw-alias-state-warn-primary)}
.dsh-pins-root .dsh-pins-card .note{margin-top:6px;padding:6px 8px;line-height:1.6;
  border-left:2px solid var(--dsw-alias-state-warn-primary);
  color:var(--dsw-alias-label-secondary);font-size:var(--dsw-font-xxxs-11-font-size,11px)}
/* Selection dock: replaces the tools row, so "you are picking" is unmistakable. Three
   compact rows (count + select all, batch actions, summary) stay readable at sidebar width. */
.dsh-pins-root .selbar{display:flex;flex-direction:column;gap:6px}
.dsh-pins-root .selbar-row{display:flex;align-items:center;gap:6px;flex-wrap:wrap}
.dsh-pins-root .selbar-top .selcount{flex:1;min-width:0;line-height:1.5;
  font-size:var(--dsw-font-xxs-strong-12);color:var(--dsw-alias-label-secondary)}
.dsh-pins-root .selbar-top .tool{flex:none}
.dsh-pins-root .selbar-summary .model-picker{flex:1;min-width:0;height:26px;padding:0 6px;box-sizing:border-box;
  border:1px solid var(--dsw-alias-border-l2);border-radius:var(--dsw-radius-sm);
  background:var(--dsw-alias-bg-base);color:var(--dsw-alias-label-primary);
  font:inherit;font-size:var(--dsw-font-xxs-12-font-size,12px);outline:none}
.dsh-pins-root .selbar-summary .model-picker:focus-visible{
  border-color:var(--dsw-alias-state-business-primary);
  box-shadow:0 0 0 3px color-mix(in srgb,var(--dsw-alias-state-business-primary) 14%,transparent)}
/* 选择片段时，勾选框要够大、选中态要够醒目：18px 的框，选中的卡片整体染淡蓝。
   蓝用 state-business-primary（DeepSeek 蓝），不用 brand-primary——后者在本主题里是
   近黑/近白的强调色，混进底色只会发灰。这两组值在白天与黑夜各有一套，mix 出来自然适配。 */
.dsh-pins-root .pick{flex:none;display:inline-flex;align-items:center;justify-content:center;
  width:18px;height:18px;margin-right:1px;box-sizing:border-box;border-radius:var(--dsw-radius-sm);
  border:1px solid var(--dsw-alias-border-l2);background:var(--dsw-alias-bg-layer-2);
  color:var(--dsw-alias-state-business-primary);
  font-size:var(--dsw-font-xxs-12-font-size,12px);line-height:1;font-weight:600}
.dsh-pins-root .dsh-pins-card[data-picked]{
  background:color-mix(in srgb,var(--dsw-alias-state-business-primary) 14%,var(--dsw-alias-bg-layer-1));
  border-color:color-mix(in srgb,var(--dsw-alias-state-business-primary) 55%,var(--dsw-alias-border-l2))}
.dsh-pins-root .dsh-pins-card[data-picked] .pick{
  background:color-mix(in srgb,var(--dsw-alias-state-business-primary) 22%,transparent);
  border-color:var(--dsw-alias-state-business-primary);color:var(--dsw-alias-state-business-primary)}

/* Summary cards in the third view. */
.dsh-pins-root .summary-card{display:flex;flex-direction:column;gap:2px;margin:0 0 6px;padding:8px 10px;cursor:pointer;
  border:1px solid var(--dsw-alias-border-l1);border-radius:var(--dsw-radius-md);background:var(--dsw-alias-bg-layer-1)}
.dsh-pins-root .summary-card:hover{background:var(--dsw-alias-interactive-bg-hover)}
.dsh-pins-root .summary-card .summary-title{font-size:var(--dsw-font-xs-strong-13);color:var(--dsw-alias-label-primary);
  overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.dsh-pins-root .summary-card .summary-meta{font-size:var(--dsw-font-xxs-strong-12);color:var(--dsw-alias-label-tertiary)}
.dsh-pins-root .summary-card .summary-draft{align-self:flex-start;font-size:var(--dsw-font-xxs-strong-12);color:var(--dsw-alias-state-warn-primary)}

/* The modal lives in shell.overlay, outside .dsh-pins-root, so its selectors stand alone. */
.summary-backdrop{position:fixed;inset:0;z-index:9000;display:flex;align-items:center;justify-content:center;
  padding:24px;background:color-mix(in srgb,var(--dsw-alias-label-primary) 28%,transparent)}
.summary-modal{position:relative;display:flex;flex-direction:column;gap:8px;width:min(720px,calc(100vw - 48px));
  height:min(78vh,820px);padding:14px 16px;overflow:hidden;
  border:1px solid var(--dsw-alias-border-l1);border-radius:var(--dsw-radius-md);
  background:var(--dsw-alias-bg-overlay);color:var(--dsw-alias-label-primary);
  box-shadow:var(--dsw-elevation-prominent)}
.summary-head{display:flex;align-items:center;gap:8px}
.summary-head .summary-title{flex:1;min-width:0;font-size:var(--dsw-font-xs-strong-13);
  overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.summary-sub{font-size:var(--dsw-font-xxs-strong-12);color:var(--dsw-alias-label-tertiary)}
.summary-body{flex:1 1 auto;min-height:0;overflow:auto;white-space:pre-wrap;line-height:1.7;
  font-size:var(--dsw-font-xs-strong-13)}
.summary-body.md-body{white-space:normal}
.summary-body.md-body p{margin:0 0 .6em}
.summary-body.md-body h3,.summary-body.md-body h4,.summary-body.md-body h5{margin:.8em 0 .4em;line-height:1.4}
.summary-body.md-body h3{font-size:var(--dsw-font-xs-strong-13)}
.summary-body.md-body h4,.summary-body.md-body h5{font-size:var(--dsw-font-xxs-strong-12)}
.summary-body.md-body ul,.summary-body.md-body ol{margin:0 0 .6em;padding-left:1.4em}
.summary-body.md-body li{margin:.15em 0}
.summary-body.md-body blockquote{margin:0 0 .6em;padding:2px 0 2px 10px;border-left:2px solid var(--dsw-alias-border-l2);color:var(--dsw-alias-label-secondary)}
.summary-body.md-body code{padding:1px 4px;border-radius:var(--dsw-radius-xs);background:var(--dsw-alias-bg-layer-2);font-family:ui-monospace,Consolas,monospace}
.summary-body.md-body pre{overflow:auto;margin:0 0 .6em;padding:8px;border-radius:var(--dsw-radius-sm);background:var(--dsw-alias-bg-layer-2)}
.summary-body.md-body pre code{padding:0;background:none}
.summary-body.md-body a{color:var(--dsw-alias-state-business-primary);text-decoration:underline}
.summary-body.md-body hr{margin:.8em 0;border:0;border-top:1px solid var(--dsw-alias-border-l2)}
.summary-body.md-body .md-table{width:100%;border-collapse:collapse;margin:0 0 .6em;font-size:inherit}
.summary-body.md-body .md-table th,.summary-body.md-body .md-table td{padding:4px 6px;text-align:left;vertical-align:top;
  border:1px solid var(--dsw-alias-border-l2)}
.summary-body.md-body .md-table th{background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-secondary)}
.summary-body.md-body ul ul,.summary-body.md-body ul ol,.summary-body.md-body ol ul,.summary-body.md-body ol ol{margin:.15em 0 .15em 0}
.summary-sources{display:flex;flex-direction:column;gap:4px;flex:0 0 auto;min-height:72px;max-height:60vh;
  overflow:auto;padding-top:2px;border-top:1px solid var(--dsw-alias-border-l2)}
.summary-resizer{position:sticky;top:0;z-index:1;flex:none;height:6px;margin:0 0 4px;cursor:ns-resize;
  background:var(--dsw-alias-bg-overlay);border-bottom:1px solid var(--dsw-alias-border-l1)}
.summary-resizer:hover{background:var(--dsw-alias-interactive-bg-hover)}
.summary-source{display:flex;flex-direction:column;gap:1px;font-size:var(--dsw-font-xxs-strong-12)}
.summary-source-where{color:var(--dsw-alias-label-secondary)}
.summary-source-excerpt{color:var(--dsw-alias-label-tertiary);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.summary-confirm{position:absolute;inset:0;z-index:3;display:flex;flex-direction:column;gap:10px;
  align-items:center;justify-content:center;padding:24px;text-align:center;
  background:var(--dsw-alias-bg-overlay)}
.summary-tabs{display:flex;gap:6px}
.summary-tabs .mini[data-on]{background:var(--dsw-alias-interactive-bg-hover-solid);border-color:var(--dsw-alias-border-l2)}
.summary-graph-wrap{position:relative;flex:1 1 auto;min-height:0;display:flex;align-items:center;justify-content:center}
.summary-graph{width:100%;height:100%;display:block;touch-action:none;cursor:grab;user-select:none}
.summary-graph:active{cursor:grabbing}
.graph-tools{position:absolute;right:6px;top:6px;display:flex;gap:4px}
.summary-graph .edge{stroke:var(--dsw-alias-border-l2);stroke-width:1.2}
.summary-graph .edge-soft{stroke:var(--dsw-alias-border-l1);stroke-width:0.8}
.summary-graph .pin{fill:var(--dsw-alias-label-tertiary)}
.summary-graph .conversation{fill:var(--dsw-alias-state-business-primary)}
.summary-graph .center{fill:var(--dsw-alias-brand-primary)}
.summary-graph .center-label{fill:var(--dsw-alias-label-primary-foreground);font-size:11px}
.summary-graph .label{fill:var(--dsw-alias-label-secondary);font-size:11px}
.summary-graph .count{fill:var(--dsw-alias-label-tertiary);font-size:10px}
.summary-actions{display:flex;flex-wrap:wrap;gap:6px;justify-content:flex-end}
.summary-actions .mini,.summary-modal .mini{cursor:pointer;padding:3px 8px;
  border:1px solid var(--dsw-alias-border-l1);border-radius:var(--dsw-radius-sm);
  background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-primary);
  font-size:var(--dsw-font-xxs-strong-12)}
.summary-actions .mini:hover,.summary-modal .mini:hover{background:var(--dsw-alias-interactive-bg-hover-solid)}
.summary-actions .primary{background:var(--dsw-alias-button-primary-fill);color:var(--dsw-alias-label-primary-foreground);
  border-color:transparent}
.summary-actions .danger{color:var(--dsw-alias-state-error-primary)}
.summary-prompt summary{cursor:pointer;font-size:var(--dsw-font-xxs-strong-12);color:var(--dsw-alias-label-secondary)}
.summary-prompt pre{max-height:20vh;overflow:auto;margin:6px 0 0;padding:8px;white-space:pre-wrap;
  border-radius:var(--dsw-radius-sm);background:var(--dsw-alias-bg-layer-2);
  font-size:var(--dsw-font-xxs-strong-12);color:var(--dsw-alias-label-secondary)}
.summary-title-input,.summary-paste{width:100%;padding:6px 8px;border:1px solid var(--dsw-alias-border-l1);
  border-radius:var(--dsw-radius-sm);background:var(--dsw-alias-bg-layer-2);
  color:var(--dsw-alias-label-primary);font:inherit;font-size:var(--dsw-font-xxs-strong-12)}
.summary-paste{min-height:180px;resize:vertical;line-height:1.6}
.summary-modal.is-paste{height:auto;max-height:min(84vh,860px)}
.summary-modal.is-paste .summary-paste{flex:1 1 auto}
.summary-modal.is-edit{height:auto;max-height:min(86vh,900px)}
.summary-modal.is-edit .summary-paste{flex:1 1 auto}
.summary-edit-preview{display:flex;flex-direction:column;gap:4px;flex:0 1 auto;min-height:0;max-height:38vh;
  overflow:auto;padding:8px 10px;border:1px solid var(--dsw-alias-border-l1);
  border-radius:var(--dsw-radius-sm);background:var(--dsw-alias-bg-layer-2)}
.summary-edit-preview .summary-title{font-size:var(--dsw-font-xs-strong-13);color:var(--dsw-alias-label-primary);
  overflow-wrap:anywhere}
.summary-edit-preview .summary-body{flex:none;min-height:0;overflow:visible}
.summary-edit-actions{display:flex;align-items:center;flex-wrap:wrap;gap:6px}
.summary-edit-spacer{flex:1 1 auto}

/* Batch confirmation dialog: lives in shell.overlay, outside .dsh-pins-root. */
.batch-backdrop{position:fixed;inset:0;z-index:9100;display:flex;align-items:center;justify-content:center;
  padding:24px;background:color-mix(in srgb,var(--dsw-alias-label-primary) 28%,transparent);
  animation:dsh-pins-batch-fade 140ms ease-out}
.batch-dialog{display:flex;flex-direction:column;gap:10px;width:min(460px,calc(100vw - 40px));
  max-height:min(84vh,680px);padding:14px 16px;box-sizing:border-box;overflow:hidden;
  border:1px solid var(--dsw-alias-border-l1);border-radius:var(--dsw-radius-md);
  background:var(--dsw-alias-bg-overlay);color:var(--dsw-alias-label-primary);
  box-shadow:var(--dsw-elevation-prominent);animation:dsh-pins-batch-in 160ms cubic-bezier(.2,.8,.2,1)}
.batch-dialog:focus{outline:none}
@keyframes dsh-pins-batch-fade{from{opacity:0}to{opacity:1}}
@keyframes dsh-pins-batch-in{from{opacity:0;transform:translateY(6px) scale(.985)}to{opacity:1;transform:none}}
.batch-head{display:flex;align-items:center;gap:8px;min-width:0}
.batch-glyph{flex:none;display:inline-flex;align-items:center;justify-content:center;width:24px;height:24px;
  border-radius:var(--dsw-radius-sm);font-size:var(--dsw-font-xxs-strong-12);
  background:color-mix(in srgb,var(--dsw-alias-state-business-primary) 12%,transparent);
  color:var(--dsw-alias-state-business-primary)}
.batch-dialog[data-kind="unpin"] .batch-glyph{background:color-mix(in srgb,var(--dsw-alias-state-error-primary) 12%,transparent);
  color:var(--dsw-alias-state-error-primary)}
.batch-title{flex:1;min-width:0;font-size:var(--dsw-font-xs-strong-13);
  overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.batch-close{flex:none;width:24px;height:24px;display:inline-flex;align-items:center;justify-content:center;
  padding:0;border:none;border-radius:var(--dsw-radius-sm);background:transparent;
  color:var(--dsw-alias-label-tertiary);font:inherit;font-size:var(--dsw-font-xxxs-11-font-size,11px);
  line-height:1;cursor:pointer}
.batch-close:hover{background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-primary)}
.batch-close:disabled{opacity:.4;cursor:default;background:transparent}
.batch-sub{font-size:var(--dsw-font-xxs-12-font-size,12px);color:var(--dsw-alias-label-tertiary);line-height:1.6}
.batch-list{display:flex;flex-direction:column;min-height:0;max-height:min(36vh,260px);overflow:auto;
  padding:2px;border:1px solid var(--dsw-alias-border-l1);border-radius:var(--dsw-radius-sm);
  background:var(--dsw-alias-bg-layer-1)}
.batch-item{display:flex;flex-direction:column;gap:2px;padding:6px 8px;border-radius:var(--dsw-radius-xs)}
.batch-item+.batch-item{border-top:1px solid var(--dsw-alias-border-l1)}
.batch-item-where{display:flex;align-items:center;gap:6px;min-width:0;font-size:var(--dsw-font-xxxs-11-font-size,11px);
  color:var(--dsw-alias-label-tertiary);line-height:1.5}
.batch-item-origin{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.batch-item-flag{flex:none;padding:0 6px;border-radius:999px;line-height:16px;
  background:color-mix(in srgb,var(--dsw-alias-state-business-primary) 12%,transparent);
  color:var(--dsw-alias-state-business-primary);font-size:var(--dsw-font-xxxs-11-font-size,11px)}
.batch-item-text{font-size:var(--dsw-font-xxs-strong-12);color:var(--dsw-alias-label-secondary);
  overflow:hidden;text-overflow:ellipsis;white-space:nowrap;line-height:1.6}
.batch-tagbox{display:flex;flex-direction:column;gap:6px}
.batch-tagbox input{width:100%;box-sizing:border-box;height:30px;padding:0 9px;
  border:1px solid var(--dsw-alias-border-l2);border-radius:var(--dsw-radius-sm);
  background:var(--dsw-alias-bg-base);color:var(--dsw-alias-label-primary);font:inherit;
  font-size:var(--dsw-font-xxs-12-font-size,12px);outline:none;
  transition:border-color 140ms cubic-bezier(0,0,.2,1),box-shadow 140ms cubic-bezier(0,0,.2,1)}
.batch-tagbox input:focus{border-color:var(--dsw-alias-state-business-primary);
  box-shadow:0 0 0 3px color-mix(in srgb,var(--dsw-alias-state-business-primary) 14%,transparent)}
.batch-tagbox input::placeholder{color:var(--dsw-alias-label-tertiary)}
.batch-suggest{display:flex;flex-wrap:wrap;gap:5px;max-height:64px;overflow:auto}
.batch-chip{flex:none;max-width:100%;padding:2px 8px;border:1px solid var(--dsw-alias-border-l2);
  border-radius:999px;background:transparent;color:var(--dsw-alias-label-secondary);
  font:inherit;font-size:var(--dsw-font-xxxs-11-font-size,11px);line-height:18px;cursor:pointer;
  overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.batch-chip:hover{border-color:var(--dsw-alias-state-business-primary);
  background:color-mix(in srgb,var(--dsw-alias-state-business-primary) 9%,transparent);
  color:var(--dsw-alias-label-primary)}
.batch-chip[data-on]{border-color:var(--dsw-alias-state-business-primary);
  background:color-mix(in srgb,var(--dsw-alias-state-business-primary) 14%,transparent);
  color:var(--dsw-alias-label-primary)}
.batch-hint{font-size:var(--dsw-font-xxxs-11-font-size,11px);color:var(--dsw-alias-label-tertiary);line-height:1.6}
.batch-hint.is-warn{color:var(--dsw-alias-state-warn-primary)}
.batch-warn{padding:8px 10px;border-left:2px solid var(--dsw-alias-state-error-primary);
  border-radius:var(--dsw-radius-sm);
  background:color-mix(in srgb,var(--dsw-alias-state-error-primary) 7%,transparent);
  color:var(--dsw-alias-label-secondary);font-size:var(--dsw-font-xxs-12-font-size,12px);line-height:1.6}
.batch-error{padding:7px 9px;border:1px solid var(--dsw-alias-state-error-primary);
  border-radius:var(--dsw-radius-sm);
  background:color-mix(in srgb,var(--dsw-alias-state-error-primary) 8%,transparent);
  color:var(--dsw-alias-state-error-primary);font-size:var(--dsw-font-xxs-12-font-size,12px);line-height:1.6}
.batch-actions{display:flex;justify-content:flex-end;gap:8px;margin-top:2px}
.batch-btn{height:28px;padding:0 12px;border:1px solid var(--dsw-alias-border-l2);
  border-radius:var(--dsw-radius-sm);background:transparent;color:var(--dsw-alias-label-secondary);
  font:inherit;font-size:var(--dsw-font-xxs-12-font-size,12px);line-height:1;cursor:pointer}
.batch-btn:hover{background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-primary)}
.batch-btn:focus-visible{outline:none;
  box-shadow:0 0 0 2px var(--dsw-alias-bg-overlay),0 0 0 4px var(--dsw-focus-ring-color,var(--dsw-alias-state-business-primary))}
.batch-btn.is-primary{border-color:transparent;background:var(--dsw-alias-button-primary-fill);
  color:var(--dsw-alias-label-primary-foreground)}
.batch-btn.is-primary:hover{background:var(--dsw-alias-button-primary-hover);color:var(--dsw-alias-label-primary-foreground)}
.batch-btn.is-danger{border-color:color-mix(in srgb,var(--dsw-alias-state-error-primary) 45%,var(--dsw-alias-border-l2));
  background:color-mix(in srgb,var(--dsw-alias-state-error-primary) 8%,transparent);
  color:var(--dsw-alias-state-error-primary)}
.batch-btn.is-danger:hover{background:color-mix(in srgb,var(--dsw-alias-state-error-primary) 15%,transparent);
  color:var(--dsw-alias-state-error-primary)}
.batch-btn:disabled{opacity:.45;cursor:default}
.batch-btn:disabled:hover{background:transparent;color:var(--dsw-alias-label-secondary)}
.batch-btn.is-primary:disabled:hover{background:var(--dsw-alias-button-primary-fill);color:var(--dsw-alias-label-primary-foreground)}
.batch-btn.is-danger:disabled:hover{background:color-mix(in srgb,var(--dsw-alias-state-error-primary) 8%,transparent);
  color:var(--dsw-alias-state-error-primary)}
@media (prefers-reduced-motion:reduce){.batch-backdrop,.batch-dialog{animation:none}}

/* Prompt editor on the settings page. */
.dsh-pins-settings .api-input{flex:1;min-width:0;padding:4px 6px;border:1px solid var(--dsw-alias-border-l1);border-radius:var(--dsw-radius-sm);background:var(--dsw-alias-bg-layer-1);color:var(--dsw-alias-label-primary);font-size:var(--dsw-font-xxs-strong-12)}
/* 模型列表：每个模型一张小卡（状态点 / 名称 / 徽标 / 地址 / 操作），点进卡片才进入编辑页。 */
.dsh-pins-settings .model-toolbar{display:flex;align-items:center;gap:8px;margin:8px 0 2px;flex-wrap:wrap}
.dsh-pins-settings .model-toolbar .hint{flex:1;min-width:0;margin:0}
.dsh-pins-settings .model-list{display:flex;flex-direction:column;gap:8px;margin-top:8px}
.dsh-pins-settings .model-card{display:flex;align-items:center;gap:10px;padding:10px 12px;cursor:pointer;
  border:1px solid var(--dsw-alias-border-l1);border-radius:var(--dsw-radius-md);
  background:var(--dsw-alias-bg-layer-1);transition:border-color 140ms ease,background 140ms ease}
.dsh-pins-settings .model-card:hover{border-color:var(--dsw-alias-border-l2);background:var(--dsw-alias-interactive-bg-hover)}
.dsh-pins-settings .model-card.is-active{border-color:color-mix(in srgb,var(--dsw-alias-state-business-primary) 45%,var(--dsw-alias-border-l2));
  background:color-mix(in srgb,var(--dsw-alias-state-business-primary) 7%,var(--dsw-alias-bg-layer-1))}
.dsh-pins-settings .model-card:focus-visible{outline:none;
  box-shadow:0 0 0 2px color-mix(in srgb,var(--dsw-alias-state-business-primary) 40%,transparent)}
.dsh-pins-settings .model-dot{flex:none;width:8px;height:8px;border-radius:50%;background:var(--dsw-alias-border-l2)}
.dsh-pins-settings .model-dot[data-ready]{background:var(--dsw-alias-state-business-primary)}
.dsh-pins-settings .model-main{flex:1;min-width:0;display:flex;flex-direction:column;gap:2px}
.dsh-pins-settings .model-title-row{display:flex;align-items:center;gap:6px;min-width:0}
.dsh-pins-settings .model-name{font:var(--dsw-font-xs-strong-13);color:var(--dsw-alias-label-primary);
  white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.dsh-pins-settings .model-badge{flex:none;padding:0 6px;border-radius:999px;line-height:16px;
  border:1px solid var(--dsw-alias-border-l2);color:var(--dsw-alias-label-tertiary);
  font-size:var(--dsw-font-xxxs-11-font-size,11px);font-weight:400}
.dsh-pins-settings .model-badge.is-on{border-color:color-mix(in srgb,var(--dsw-alias-state-business-primary) 45%,transparent);
  background:color-mix(in srgb,var(--dsw-alias-state-business-primary) 10%,transparent);
  color:var(--dsw-alias-state-business-primary)}
.dsh-pins-settings .model-badge.is-warn{border-color:var(--dsw-alias-state-warn-primary);color:var(--dsw-alias-state-warn-primary)}
.dsh-pins-settings .model-url{font-size:var(--dsw-font-xxs-12-font-size,12px);color:var(--dsw-alias-state-business-primary);
  white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.dsh-pins-settings .model-meta{font-size:var(--dsw-font-xxs-12-font-size,12px);color:var(--dsw-alias-label-tertiary);
  white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.dsh-pins-settings .model-actions{flex:none;display:flex;gap:6px;align-items:center;flex-wrap:wrap;justify-content:flex-end}
.dsh-pins-settings .model-empty{display:flex;flex-direction:column;gap:6px;align-items:flex-start;margin-top:8px;
  padding:14px;border:1px dashed var(--dsw-alias-border-l2);border-radius:var(--dsw-radius-md);
  color:var(--dsw-alias-label-tertiary);font-size:var(--dsw-font-xxs-12-font-size,12px)}
.dsh-pins-settings .model-empty b{color:var(--dsw-alias-label-primary);font:var(--dsw-font-xs-strong-13)}
.dsh-pins-settings .model-editor-top{margin:6px 0 2px}
.dsh-pins-settings .model-status{display:flex;align-items:center;gap:8px;margin:8px 0 2px;flex-wrap:wrap}
.dsh-pins-settings .model-danger{display:flex;align-items:center;gap:8px;margin-top:10px;padding-top:10px;
  border-top:1px solid var(--dsw-alias-border-l1);flex-wrap:wrap}
.dsh-pins-settings .model-danger .hint{margin:0}
.dsh-pins-settings .mini.is-accent{border-color:color-mix(in srgb,var(--dsw-alias-state-business-primary) 40%,var(--dsw-alias-border-l2));
  background:color-mix(in srgb,var(--dsw-alias-state-business-primary) 8%,transparent);color:var(--dsw-alias-label-primary)}
.dsh-pins-settings .mini.is-accent:hover{background:color-mix(in srgb,var(--dsw-alias-state-business-primary) 14%,transparent)}
.dsh-pins-settings .mini.is-danger{border-color:color-mix(in srgb,var(--dsw-alias-state-error-primary) 40%,var(--dsw-alias-border-l2));
  color:var(--dsw-alias-state-error-primary)}
.dsh-pins-settings .prompt-editor{width:100%;padding:8px;resize:vertical;
  border:1px solid var(--dsw-alias-border-l1);border-radius:var(--dsw-radius-sm);
  background:var(--dsw-alias-bg-layer-1);color:var(--dsw-alias-label-primary);
  font-family:ui-monospace,SFMono-Regular,Consolas,monospace;
  font-size:var(--dsw-font-xxs-strong-12);line-height:1.6}
.dsh-pins-settings .preview{margin-top:2px;padding:8px;display:flex;flex-direction:column;gap:6px;
  border:1px solid var(--dsw-alias-border-l1);border-radius:var(--dsw-radius-sm)}
.dsh-pins-settings .conflicts{display:flex;flex-direction:column;gap:4px;max-height:260px;overflow-y:auto;
  overscroll-behavior:contain}
.dsh-pins-settings .conflict{display:flex;align-items:baseline;gap:6px;cursor:pointer;
  font-size:var(--dsw-font-xxs-12-font-size,12px);color:var(--dsw-alias-label-secondary)}
.dsh-pins-settings .conflict .diff{flex:none;color:var(--dsw-alias-state-warn-primary)}
.dsh-pins-settings .conflict .snippet{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;
  color:var(--dsw-alias-label-tertiary)}
.dsh-pins-settings .conflict input,.dsh-pins-settings label.mini input{flex:none;margin:0}
.dsh-pins-settings label.mini{display:inline-flex;align-items:center;gap:4px;cursor:pointer}
.dsh-pins-settings .head{display:flex;align-items:center;gap:6px;flex-wrap:wrap}
.dsh-pins-settings .settings-nav{position:sticky;top:0;z-index:2;display:flex;flex-wrap:wrap;gap:6px;
  padding:6px 0;background:var(--dsw-alias-bg-base)}
.dsh-pins-settings .settings-root{display:flex;flex-direction:column;gap:6px;width:100%}
.dsh-pins-settings .settings-root-title{font-size:var(--dsw-font-xs-strong-13);color:var(--dsw-alias-label-primary)}
.dsh-pins-settings .settings-entry{display:flex;flex-direction:column;gap:2px;align-items:flex-start;width:100%;
  padding:8px 10px;cursor:pointer;text-align:left;
  border:1px solid var(--dsw-alias-border-l1);border-radius:var(--dsw-radius-md);
  background:var(--dsw-alias-bg-layer-1);color:var(--dsw-alias-label-primary)}
.dsh-pins-settings .settings-entry:hover{background:var(--dsw-alias-interactive-bg-hover)}
.dsh-pins-settings .settings-entry-desc{font-size:var(--dsw-font-xxs-strong-12);color:var(--dsw-alias-label-tertiary)}
.dsh-pins-settings .settings-page[hidden]{display:none}
.dsh-pins-settings .head .hint{flex:1 0 100%;margin:2px 0 0}
.dsh-pins-settings .info{display:inline-flex;align-items:center;justify-content:center;
  width:18px;height:18px;padding:0;border:0;border-radius:var(--dsw-radius-xs);flex:none;
  background:0 0;cursor:pointer;color:var(--dsw-alias-label-tertiary);
  font-size:var(--dsw-font-xs-13-font-size,13px);line-height:1}
.dsh-pins-settings .info:hover,.dsh-pins-settings .info[aria-expanded="true"]{
  color:var(--dsw-alias-label-primary);background:var(--dsw-alias-interactive-bg-hover)}
.dsh-pins-settings .toggle{min-width:64px;padding:4px 10px;margin-left:auto;
  border:1px solid var(--dsw-alias-border-l2);border-radius:var(--dsw-radius-sm);
  background:var(--dsw-alias-bg-base);color:var(--dsw-alias-label-secondary);font:inherit;
  font-size:var(--dsw-font-xxs-12-font-size,12px);cursor:pointer;
  transition:border-color 140ms cubic-bezier(0,0,.2,1)}
.dsh-pins-settings .toggle[data-on]{border-color:var(--dsw-alias-brand-primary);
  color:var(--dsw-alias-label-primary)}
/* ×0 is information, not a problem: dim it instead of colouring it. */
.dsh-pins-root .tagmgr-count[data-zero]{color:var(--dsw-alias-label-tertiary);opacity:.85}
.dsh-pins-root .empty{margin:28px 16px;color:var(--dsw-alias-label-secondary);line-height:1.8;
  text-align:center;font-size:var(--dsw-font-xs-13-font-size,13px)}
.dsh-pins-root .empty b{display:block;margin-bottom:8px;color:var(--dsw-alias-label-primary);
  font:var(--dsw-font-xs-strong-13)}
.dsh-pins-root .empty kbd{display:inline-block;padding:0 5px;border:1px solid var(--dsw-alias-border-l2);
  border-radius:var(--dsw-radius-xs);background:var(--dsw-alias-interactive-bg-hover-solid);
  color:var(--dsw-alias-label-secondary);font:inherit;
  font-size:var(--dsw-font-xxxs-11-font-size,11px);line-height:18px}
.dsh-pins-root .note{margin:0;color:var(--dsw-alias-state-warn-primary);
  font-size:var(--dsw-font-xxs-12-font-size,12px);line-height:1.6}
.dsh-pins-root .storage-warn{padding:7px 9px;border:1px solid var(--dsw-alias-state-error-primary);
  border-radius:var(--dsw-radius-sm);
  background:color-mix(in srgb,var(--dsw-alias-state-error-primary) 8%,transparent);
  color:var(--dsw-alias-state-error-primary);font-size:var(--dsw-font-xxs-12-font-size,12px);line-height:1.6}
/* The floating surfaces sit above conversation text, so they carry the host's
   prominent elevation instead of a hand-mixed black shadow that would go muddy on
   the dark theme. */
.dsh-pins-note{position:fixed;left:50%;bottom:72px;transform:translateX(-50%);z-index:30;
  max-width:min(480px, calc(100vw - 32px));padding:7px 14px;border-radius:var(--dsw-radius-md);
  border:1px solid var(--dsw-alias-border-l2);background:var(--dsw-alias-bg-overlay);
  color:var(--dsw-alias-label-primary);font-size:var(--dsw-font-xxs-12-font-size,12px);
  line-height:var(--dsw-font-xxs-12-line-height,18px);font-family:inherit;text-align:center;
  box-shadow:var(--dsw-elevation-prominent);pointer-events:none;
  animation:dsh-pins-note-in 200ms cubic-bezier(.215,.61,.355,1)}
@keyframes dsh-pins-note-in{
  from{opacity:0;transform:translate(-50%, 4px)}
  to{opacity:1;transform:translate(-50%, 0)}}
/* An error notice may not retire on a timer, so it needs a way to be dismissed by hand.
   The row turns into a flex line only in the error case, leaving confirmations as the
   single centred line they have always been. */
.dsh-pins-note.is-error{display:flex;align-items:center;gap:8px;pointer-events:auto;
  border-color:var(--dsw-alias-state-error-primary);color:var(--dsw-alias-state-error-primary)}
.dsh-pins-root .note.is-error{display:flex;align-items:center;gap:6px;
  color:var(--dsw-alias-state-error-primary)}
.dsh-pins-note .note-text,.dsh-pins-root .note .note-text{min-width:0}
.note-x{flex:none;padding:0 3px;border:0;background:none;color:inherit;font:inherit;
  line-height:1;cursor:pointer;opacity:.7}
.note-x:hover,.note-x:focus-visible{opacity:1}
.dsh-pins-note .note-x:focus-visible,.dsh-pins-root .note .note-x:focus-visible{
  outline:none;box-shadow:0 0 0 2px var(--dsw-alias-bg-layer-1),0 0 0 4px var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary))}
/* 固定片段设置页：设置导航与插件页都渲染它，位于 .dsh-pins-root 之外，
   所以自带前缀。 */
.dsh-pins-settings{display:flex;flex-direction:column;gap:10px;max-width:560px;
  color:var(--dsw-alias-label-primary);font-size:var(--dsw-font-xxs-12-font-size,12px);
  line-height:var(--dsw-font-xxs-12-line-height,18px)}
.dsh-pins-settings h3{margin:0;font-size:var(--dsw-font-xs-strong-13-font-size,13px);
  line-height:var(--dsw-font-xs-strong-13-line-height,20px);font-weight:500}
.dsh-pins-settings .row{display:flex;align-items:baseline;gap:8px;flex-wrap:wrap}
.dsh-pins-settings .k{flex:none;min-width:4em;color:var(--dsw-alias-label-secondary)}
.dsh-pins-settings .v{font-variant-numeric:tabular-nums}
.dsh-pins-settings .hint{margin:0;color:var(--dsw-alias-label-tertiary)}
.dsh-pins-settings .warn{padding:7px 9px;border:1px solid var(--dsw-alias-state-warn-primary);
  border-radius:var(--dsw-radius-sm);
  background:color-mix(in srgb,var(--dsw-alias-state-warn-primary) 8%,transparent)}
.dsh-pins-settings button.mini{align-self:flex-start;padding:4px 10px;
  border:1px solid var(--dsw-alias-border-l2);border-radius:var(--dsw-radius-sm);
  background:0 0;color:var(--dsw-alias-label-primary);font:inherit;
  font-size:var(--dsw-font-xxxs-11-font-size,11px);cursor:pointer}
.dsh-pins-settings button.mini:hover{background:var(--dsw-alias-interactive-bg-hover)}
.dsh-pins-settings button.mini:focus-visible{outline:none;
  box-shadow:0 0 0 2px var(--dsw-alias-bg-layer-1),
    0 0 0 4px var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary))}
.dsh-pins-meter{height:6px;border-radius:999px;overflow:hidden;
  background:var(--dsw-alias-interactive-bg-hover-solid)}
.dsh-pins-meter > i{display:block;height:100%;border-radius:inherit;
  background:var(--dsw-alias-state-business-primary)}
.dsh-pins-meter.is-warn > i{background:var(--dsw-alias-state-warn-primary)}
.dsh-pins-meter.is-full > i{background:var(--dsw-alias-state-error-primary)}
.dsh-pins-crash{position:fixed;right:18px;bottom:64px;z-index:30;max-width:280px;padding:8px 12px;
  border:1px solid var(--dsw-alias-state-error-primary);border-radius:var(--dsw-radius-md);
  background:var(--dsw-alias-bg-overlay);color:var(--dsw-alias-state-error-primary);
  font-size:var(--dsw-font-xxxs-11-font-size,11px);line-height:1.6;font-family:inherit;
  box-shadow:var(--dsw-elevation-prominent);pointer-events:auto}

[data-dsh-pins-flash]{animation:dsh-pins-flash 2s ease-out;border-radius:var(--dsw-radius-sm)}
@keyframes dsh-pins-flash{
  0%{background:color-mix(in srgb,var(--dsw-alias-brand-primary) 26%,transparent)}
  100%{background:transparent}}
::highlight(dsh-pins-flash){background-color:color-mix(in srgb,var(--dsw-alias-brand-primary) 40%,transparent)}

/* The durable mark on every pinned passage (jump lands on the same colour). */
/* The action bar for a passage under the pointer. Same button metrics as the selection bar, so
   the two layers read as one control whose contents change with the situation. */
.dsh-pins-hoverbar{position:fixed;z-index:2147483000;display:inline-flex;flex-flow:row wrap;
  align-items:center;gap:4px;padding:4px;max-width:min(320px,90vw);
  border:1px solid var(--dsw-alias-border-l1);border-radius:var(--dsw-radius-sm);
  background:var(--dsw-alias-bg-overlay);box-shadow:var(--dsw-elevation-soft)}
.dsh-pins-hoverbar button{display:inline-flex;align-items:center;height:26px;padding:0 9px;
  border:none;border-radius:var(--dsw-radius-sm);background:transparent;
  color:var(--dsw-alias-label-secondary);font:inherit;
  font-size:var(--dsw-font-xxs-12-font-size,12px);cursor:pointer}
.dsh-pins-hoverbar button:hover{background:var(--dsw-alias-interactive-bg-hover);
  color:var(--dsw-alias-label-primary)}
.dsh-pins-hoverbar .sep{width:1px;height:16px;margin:0 3px;background:var(--dsw-alias-border-l2);flex:none}
.dsh-pins-hoverbar input{width:200px;height:26px;padding:0 8px;border:1px solid var(--dsw-alias-border-l2);
  border-radius:var(--dsw-radius-sm);background:var(--dsw-alias-bg-base);
  color:var(--dsw-alias-label-primary);font:inherit;
  font-size:var(--dsw-font-xxs-12-font-size,12px);outline:none}
.dsh-pins-hoverbar input:focus{border-color:var(--dsw-alias-brand-primary)}
.dsh-pins-hoverbar .dsh-pins-suggest{flex:1 0 100%;margin-top:2px}
/* The hovered passage gets its own entry so it can read as the one under the pointer while
   its neighbours stay in the shared colour. Both colours come from tokens, so light and dark
   themes decide for themselves. */
::highlight(dsh-pins-focus){background-color:color-mix(in srgb,var(--dsw-alias-state-business-primary) 34%,transparent)}
.dsh-pins-hover-edge{position:fixed;width:2px;border-radius:1px;pointer-events:none;z-index:2147483000;
  background:var(--dsw-alias-state-business-primary);
  box-shadow:0 0 4px color-mix(in srgb,var(--dsw-alias-state-business-primary) 55%,transparent)}
::highlight(dsh-pins-mark){background-color:color-mix(in srgb,var(--dsw-alias-brand-primary) 22%,transparent);
  text-decoration:underline;text-decoration-color:color-mix(in srgb,var(--dsw-alias-brand-primary) 60%,transparent);
  text-decoration-thickness:1px;text-underline-offset:3px}
mark[data-dsh-pins-mark]{background-color:color-mix(in srgb,var(--dsw-alias-brand-primary) 22%,transparent);color:inherit;
  border-bottom:1px solid color-mix(in srgb,var(--dsw-alias-brand-primary) 60%,transparent);
  border-radius:var(--dsw-radius-xs)}

.dsh-pins-return{position:fixed;right:18px;bottom:18px;z-index:30;display:flex;align-items:center;gap:6px;
  padding:7px 12px;border:1px solid var(--dsw-alias-border-l2);border-radius:999px;
  background:var(--dsw-alias-bg-overlay);color:var(--dsw-alias-label-primary);font:inherit;
  font-size:var(--dsw-font-xxs-12-font-size,12px);cursor:pointer;
  box-shadow:var(--dsw-elevation-prominent);pointer-events:auto}
.dsh-pins-return:hover{background:var(--dsw-alias-interactive-bg-hover-solid)}
.dsh-pins-bar .btn-quote{color:var(--dsw-alias-label-secondary)}

/* Left sidebar footer action: a control beside Settings that opens the right column's
   pin tab. The host decides the row height, so nothing here fixes one. */
.dsh-pins-entry{position:relative;display:inline-flex;align-items:center;gap:6px;height:28px;padding:0 8px;
  border:none;border-radius:var(--dsw-radius-sm);background:transparent;
  color:var(--dsw-alias-label-secondary);font:inherit;
  font-size:var(--dsw-font-xxs-12-font-size,12px);font-family:inherit;cursor:pointer;white-space:nowrap}
.dsh-pins-entry:hover{background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-primary)}
.dsh-pins-entry.is-flash{background:color-mix(in srgb,var(--dsw-alias-brand-primary) 10%,transparent);
  color:var(--dsw-alias-label-primary)}
.dsh-pins-entry-label{overflow:hidden;text-overflow:ellipsis}
.dsh-pins-entry-count{min-width:16px;height:16px;padding:0 5px;border-radius:999px;
  background:var(--dsw-alias-brand-primary);color:var(--dsw-alias-label-primary-foreground);
  font-size:var(--dsw-font-xxxs-11-font-size,11px);line-height:16px;text-align:center;
  font-variant-numeric:tabular-nums}

/* Keyboard focus is a double ring, not the browser outline: the inner ring is the
   surface the control sits on, the outer one the host's focus colour. It follows the
   border radius, which an outline on a 12px-radius card does not. Declared last so it
   wins over the hover elevation, and only for :focus-visible, so a mouse click never
   draws it. */
.dsh-pins-card:focus-visible,
.dsh-pins-bar button:focus-visible,
.dsh-pins-root button:focus-visible,
.dsh-pins-root .tag:focus-visible,
.dsh-pins-return:focus-visible,
.dsh-pins-entry:focus-visible{outline:none;
  box-shadow:0 0 0 2px var(--dsw-alias-bg-layer-1),
    0 0 0 4px var(--dsw-focus-ring-color,var(--dsw-alias-state-business-primary))}

/* Reduced motion keeps the feedback but drops the movement: the new pin still marks
   its card with a flat border, and the jump flash becomes a static tint that the
   existing 2s timer removes. */
@media (prefers-reduced-motion:reduce){
  .dsh-pins-bar button,.dsh-pins-root button,.dsh-pins-root .tag,.dsh-pins-entry,
  .dsh-pins-return,.dsh-pins-card,.dsh-pins-card .txt,.dsh-pins-card[data-open] .txt.is-open,
  .dsh-pins-bar input,.dsh-pins-root .search input,.dsh-pins-card .tagrow input{transition:none}
  .dsh-pins-card.is-pulse,.dsh-pins-card.is-fresh,.dsh-pins-root .group-block.is-pulse,
  .dsh-pins-note,[data-dsh-pins-flash],.dsh-pins-map-edge{animation:none}
  .dsh-pins-card.is-fresh{border-color:var(--dsw-alias-brand-primary);
    background:color-mix(in srgb,var(--dsw-alias-brand-primary) 10%,transparent)}
  [data-dsh-pins-flash]{background:color-mix(in srgb,var(--dsw-alias-brand-primary) 12%,transparent)}}

/* 片段地图：项目块 / Tag 块两级同构。React 只画结构，悬停、钉住、拖块、平移缩放都
   直接写 DOM 与 SVG，不经过 React 提交；块的底色全部由 --dsh-pins-map-color 混主题令牌得到。 */
.dsh-pins-map{display:flex;flex:1;flex-direction:column;min-height:0;height:100%;position:relative;
  background:var(--dsw-alias-bg-base);color:var(--dsw-alias-label-primary);font-family:inherit}
.dsh-pins-map-head{display:flex;align-items:center;gap:8px;flex:none;padding:10px 14px;
  border-bottom:1px solid var(--dsw-alias-border-l1);font-size:var(--dsw-font-xxs-12-font-size,12px);
  color:var(--dsw-alias-label-secondary);flex-wrap:wrap}
.dsh-pins-map-head b{color:var(--dsw-alias-label-primary);font:var(--dsw-font-xxs-strong-12)}
.dsh-pins-map-badge{padding:1px 6px;border:1px solid var(--dsw-alias-border-l2);
  border-radius:var(--dsw-radius-sm);color:var(--dsw-alias-label-tertiary)}
.dsh-pins-map-pinned{color:var(--dsw-alias-label-primary);
  border-color:color-mix(in srgb,var(--dsw-alias-state-business-primary) 38%,var(--dsw-alias-border-l2));
  background:color-mix(in srgb,var(--dsw-alias-state-business-primary) 9%,transparent)}
.dsh-pins-map-spacer{flex:1;min-width:8px}
.dsh-pins-map-tool{padding:4px 10px;border:1px solid var(--dsw-alias-border-l2);
  border-radius:var(--dsw-radius-sm);background:var(--dsw-alias-bg-overlay);
  color:var(--dsw-alias-label-secondary);font:inherit;cursor:pointer}
.dsh-pins-map-tool:hover{background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-primary)}
.dsh-pins-map-seg{display:inline-flex;align-items:center;gap:2px;padding:2px;
  border:1px solid var(--dsw-alias-border-l2);border-radius:var(--dsw-radius-sm);
  background:var(--dsw-alias-bg-layer-2)}
.dsh-pins-map-seg-label{padding:0 4px 0 6px;font-size:var(--dsw-font-xxxs-11-font-size,11px);
  color:var(--dsw-alias-label-tertiary);white-space:nowrap}
.dsh-pins-map-seg-btn{height:22px;padding:0 8px;border:none;border-radius:var(--dsw-radius-sm);
  background:transparent;color:var(--dsw-alias-label-secondary);font:inherit;
  font-size:var(--dsw-font-xxxs-11-font-size,11px);cursor:pointer}
.dsh-pins-map-seg-btn:hover{color:var(--dsw-alias-label-primary);background:var(--dsw-alias-interactive-bg-hover)}
.dsh-pins-map-seg-btn[data-on]{background:var(--dsw-alias-bg-overlay);color:var(--dsw-alias-label-primary);
  font-weight:600;box-shadow:var(--dsw-elevation-soft)}
.dsh-pins-map-body{position:relative;flex:1;min-height:0;overflow:hidden;cursor:grab;touch-action:none}
.dsh-pins-map-body[data-dragging]{cursor:grabbing}
.dsh-pins-map-world{position:absolute;left:0;top:0;width:max-content;transform-origin:0 0;will-change:transform}
.dsh-pins-map-blocks{position:relative;z-index:2;width:max-content;padding:30px}
.dsh-pins-map-block-grid{display:grid;grid-template-columns:repeat(3,440px);gap:18px;align-items:start;
  width:calc(440px*3 + 18px*2)}
.dsh-pins-map-edges{position:absolute;left:0;top:0;width:100%;height:100%;overflow:visible;pointer-events:none;z-index:5}
.dsh-pins-map-edges *{pointer-events:none}
.dsh-pins-map-edge{fill:none;stroke-linecap:round;pointer-events:none;transition:opacity 110ms ease}
.dsh-pins-map-edge.base{stroke:var(--dsw-alias-border-l2);opacity:.42}
.dsh-pins-map-edge.active{opacity:.95}
.dsh-pins-map-edges.has-active .dsh-pins-map-edge.base{opacity:.1}
.dsh-pins-map-edge-label{font-size:var(--dsw-font-xxxs-11-font-size,11px);font-weight:600;
  fill:var(--dsw-alias-label-secondary);paint-order:stroke;stroke:var(--dsw-alias-bg-base);
  stroke-width:3.5px;stroke-linejoin:round;pointer-events:none}
.dsh-pins-map-edge-dot{fill:var(--dsw-alias-bg-base);stroke-width:2}

/* Blocks: every color comes from the block's own --dsh-pins-map-color mixed with theme tokens. */
.dsh-pins-map-block{position:relative;background:var(--dsw-alias-bg-overlay);
  border:1px solid color-mix(in srgb,var(--dsh-pins-map-color) 28%,var(--dsw-alias-border-l1));
  border-radius:var(--dsw-radius-md);box-shadow:var(--dsw-elevation-prominent);
  transition:opacity 140ms ease,border-color 140ms ease,box-shadow 140ms ease}
.dsh-pins-map-blocks.has-active .dsh-pins-map-block:not(.is-related){opacity:.4}
.dsh-pins-map-block.is-related{border-color:color-mix(in srgb,var(--dsh-pins-map-color) 58%,var(--dsw-alias-border-l2))}
.dsh-pins-map-block.is-dragging{z-index:20;
  box-shadow:var(--dsw-elevation-prominent),0 0 0 2px color-mix(in srgb,var(--dsh-pins-map-color) 35%,transparent)}
.dsh-pins-map-block.is-folded{box-shadow:var(--dsw-elevation-soft)}
.dsh-pins-map-block-head{position:relative;display:flex;align-items:center;gap:9px;padding:10px 9px 9px 12px;
  border-bottom:1px solid color-mix(in srgb,var(--dsh-pins-map-color) 17%,var(--dsw-alias-border-l1));
  border-radius:calc(var(--dsw-radius-md) - 1px) calc(var(--dsw-radius-md) - 1px) 0 0;
  background:linear-gradient(90deg,color-mix(in srgb,var(--dsh-pins-map-color) 11%,var(--dsw-alias-bg-overlay)),
    var(--dsw-alias-bg-overlay) 72%);
  cursor:grab;user-select:none}
.dsh-pins-map-block-head:active{cursor:grabbing}
.dsh-pins-map-block.is-folded .dsh-pins-map-block-head{border-bottom-color:transparent;
  border-radius:calc(var(--dsw-radius-md) - 1px)}
.dsh-pins-map-color{flex:none;width:10px;height:10px;border-radius:50%;
  background:var(--dsh-pins-map-color);
  box-shadow:0 0 0 3px color-mix(in srgb,var(--dsh-pins-map-color) 17%,transparent)}
.dsh-pins-map-block-title-wrap{flex:1;min-width:0}
.dsh-pins-map-block-title{display:flex;align-items:center;gap:6px;
  font-size:14px;font-weight:700;line-height:1.35;color:var(--dsw-alias-label-primary)}
.dsh-pins-map-block-title-text{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.dsh-pins-map-block-meta{margin-top:2px;font-size:12px;
  color:var(--dsw-alias-label-tertiary);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.dsh-pins-map-current{flex:none;font-size:11px;line-height:1;padding:3px 5px;border-radius:999px;font-weight:600;
  color:var(--dsw-alias-label-primary);
  background:color-mix(in srgb,var(--dsh-pins-map-color) 18%,transparent);
  border:1px solid color-mix(in srgb,var(--dsh-pins-map-color) 36%,transparent)}
.dsh-pins-map-chip,.dsh-pins-map-badge-btn{flex:none;height:22px;padding:0 8px;border-radius:999px;
  border:1px solid color-mix(in srgb,var(--dsh-pins-map-color) 32%,var(--dsw-alias-border-l2));
  background:color-mix(in srgb,var(--dsh-pins-map-color) 7%,var(--dsw-alias-bg-overlay));
  color:var(--dsw-alias-label-secondary);font:inherit;font-size:12px;
  font-weight:600;line-height:1;cursor:pointer;white-space:nowrap;
  transition:background 140ms ease,color 140ms ease,border-color 140ms ease,box-shadow 140ms ease}
.dsh-pins-map-chip:hover,.dsh-pins-map-badge-btn:hover{color:var(--dsw-alias-label-primary);
  background:color-mix(in srgb,var(--dsh-pins-map-color) 14%,var(--dsw-alias-bg-overlay));
  border-color:color-mix(in srgb,var(--dsh-pins-map-color) 55%,var(--dsw-alias-border-l2))}
.dsh-pins-map-chip.is-pinned,.dsh-pins-map-badge-btn.is-pinned{color:var(--dsw-alias-label-primary);
  background:color-mix(in srgb,var(--dsh-pins-map-color) 22%,var(--dsw-alias-bg-overlay));
  border-color:var(--dsh-pins-map-color);
  box-shadow:0 0 0 2px color-mix(in srgb,var(--dsh-pins-map-color) 20%,transparent)}
.dsh-pins-map-port{flex:none;height:22px;padding:0 8px;border-radius:999px;
  border:1px dashed color-mix(in srgb,var(--dsh-pins-map-color) 70%,var(--dsw-alias-border-l2));
  background:color-mix(in srgb,var(--dsh-pins-map-color) 14%,transparent);
  color:var(--dsw-alias-label-primary);font:inherit;font-size:12px;
  font-weight:600;cursor:pointer;white-space:nowrap}
.dsh-pins-map-port:hover{background:color-mix(in srgb,var(--dsh-pins-map-color) 22%,transparent)}
.dsh-pins-map-port[hidden]{display:none}
.dsh-pins-map-fold{flex:none;width:24px;height:24px;border:none;border-radius:var(--dsw-radius-sm);
  background:transparent;color:var(--dsw-alias-label-tertiary);font:inherit;
  font-size:var(--dsw-font-xxs-12-font-size,12px);line-height:1;cursor:pointer}
.dsh-pins-map-fold:hover{background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-primary)}
.dsh-pins-map-block-body{padding:12px}
.dsh-pins-map-card-grid{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:10px}

/* Cards inside blocks. */
.dsh-pins-map-conv-card,.dsh-pins-map-pin-card{position:relative;display:flex;flex-direction:column;
  justify-content:space-between;gap:8px;min-height:66px;padding:10px 9px 9px 12px;
  border:1px solid var(--dsw-alias-border-l1);border-radius:var(--dsw-radius-sm);
  background:var(--dsw-alias-bg-layer-1);cursor:pointer;outline:none;user-select:none;overflow:hidden;
  transition:border-color 130ms ease,background 130ms ease,box-shadow 130ms ease,opacity 130ms ease}
.dsh-pins-map-conv-card::before,.dsh-pins-map-pin-card::before{content:"";position:absolute;left:0;top:9px;bottom:9px;
  width:3px;border-radius:0 3px 3px 0;background:color-mix(in srgb,var(--dsh-pins-map-color) 72%,transparent)}
.dsh-pins-map-conv-card:hover,.dsh-pins-map-pin-card:hover{
  border-color:color-mix(in srgb,var(--dsh-pins-map-color) 42%,var(--dsw-alias-border-l2));
  background:color-mix(in srgb,var(--dsh-pins-map-color) 5%,var(--dsw-alias-bg-layer-1));
  box-shadow:var(--dsw-elevation-soft)}
.dsh-pins-map-conv-card.is-dim,.dsh-pins-map-pin-card.is-dim{opacity:.25}
.dsh-pins-map-conv-card.is-lit,.dsh-pins-map-pin-card.is-lit{
  border-color:color-mix(in srgb,var(--dsh-pins-map-color) 58%,var(--dsw-alias-border-l2));
  background:color-mix(in srgb,var(--dsh-pins-map-color) 8%,var(--dsw-alias-bg-layer-1));
  box-shadow:0 0 0 2px color-mix(in srgb,var(--dsh-pins-map-color) 18%,transparent)}
.dsh-pins-map-conv-card.is-source,.dsh-pins-map-pin-card.is-source{border-color:var(--dsh-pins-map-color);
  box-shadow:0 0 0 2px color-mix(in srgb,var(--dsh-pins-map-color) 30%,transparent),var(--dsw-elevation-soft)}
.dsh-pins-map-conv-title{font-size:13px;font-weight:600;line-height:1.4;color:var(--dsw-alias-label-primary);
  display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden}
.dsh-pins-map-conv-meta{display:flex;align-items:center;justify-content:space-between;gap:6px;min-width:0;
  font-size:12px;color:var(--dsw-alias-label-tertiary)}
.dsh-pins-map-pins-label{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.dsh-pins-map-conv-card.is-current .dsh-pins-map-pins-label{
  color:color-mix(in srgb,var(--dsh-pins-map-color) 80%,var(--dsw-alias-label-primary));font-weight:600}
.dsh-pins-map-pin-text{font-size:12px;line-height:1.5;
  color:var(--dsw-alias-label-primary);
  display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden}
.dsh-pins-map-pin-meta{display:flex;align-items:center;justify-content:space-between;gap:6px;min-width:0}
.dsh-pins-map-pin-tag{font-size:11px;font-weight:600;
  color:color-mix(in srgb,var(--dsh-pins-map-color) 80%,var(--dsw-alias-label-primary));
  white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.dsh-pins-map-badge-btn{height:22px;font-size:11px}
.dsh-pins-map-load-more{grid-column:1 / -1;display:flex;align-items:center;justify-content:center;gap:3px;
  height:34px;padding:0 10px;border:1px dashed color-mix(in srgb,var(--dsh-pins-map-color) 35%,var(--dsw-alias-border-l2));
  border-radius:var(--dsw-radius-sm);background:transparent;color:var(--dsw-alias-label-secondary);
  font:inherit;font-size:12px;cursor:pointer;
  transition:background 140ms ease,color 140ms ease,border-color 140ms ease,box-shadow 140ms ease}
.dsh-pins-map-load-more:hover{background:color-mix(in srgb,var(--dsh-pins-map-color) 8%,var(--dsw-alias-bg-overlay));
  color:var(--dsw-alias-label-primary);
  border-color:color-mix(in srgb,var(--dsh-pins-map-color) 55%,var(--dsw-alias-border-l2))}
.dsh-pins-map-load-more.is-port{border-style:solid;border-color:var(--dsh-pins-map-color);
  background:color-mix(in srgb,var(--dsh-pins-map-color) 14%,var(--dsw-alias-bg-overlay));
  color:var(--dsw-alias-label-primary);
  box-shadow:0 0 0 3px color-mix(in srgb,var(--dsh-pins-map-color) 16%,transparent)}
.dsh-pins-map-load-port{color:color-mix(in srgb,var(--dsh-pins-map-color) 80%,var(--dsw-alias-label-primary));font-weight:600}
.dsh-pins-map-load-port[hidden]{display:none}

/* Floating helpers over the canvas. */
.dsh-pins-map-empty{position:absolute;inset:0;z-index:1;display:flex;flex-direction:column;align-items:center;
  justify-content:center;padding:24px;text-align:center;color:var(--dsw-alias-label-tertiary);
  font-size:var(--dsw-font-xxs-12-font-size,12px);pointer-events:none}
.dsh-pins-map-empty b{display:block;margin-bottom:6px;color:var(--dsw-alias-label-secondary)}
.dsh-pins-map-empty p{margin:0;line-height:1.6}
.dsh-pins-map-hint{position:absolute;left:50%;bottom:12px;transform:translateX(-50%);z-index:6;
  max-width:calc(100% - 28px);padding:7px 14px;border:1px solid var(--dsw-alias-border-l1);
  border-radius:999px;background:color-mix(in srgb,var(--dsw-alias-bg-overlay) 90%,transparent);
  backdrop-filter:blur(10px);color:var(--dsw-alias-label-secondary);
  font-size:var(--dsw-font-xxxs-11-font-size,11px);line-height:1.6;text-align:center;
  box-shadow:var(--dsw-elevation-soft);pointer-events:none}
.dsh-pins-map-pop{position:absolute;z-index:7;display:none;width:280px;padding:8px 10px;box-sizing:border-box;
  border:1px solid var(--dsw-alias-border-l2);border-radius:var(--dsw-radius-md);
  background:var(--dsw-alias-bg-overlay);box-shadow:var(--dsw-elevation-prominent);
  color:var(--dsw-alias-label-primary);font-size:var(--dsw-font-xxs-12-font-size,12px);
  pointer-events:none}
.dsh-pins-map-pop.is-show{display:block}
.dsh-pins-map-pop b{display:block;font-weight:600;line-height:1.5;white-space:normal}
.dsh-pins-map-pop-meta{display:flex;flex-wrap:wrap;gap:6px;margin-top:4px;color:var(--dsw-alias-label-tertiary)}
.dsh-pins-map-pop-hint{margin-top:6px;color:var(--dsw-alias-label-primary)}
.dsh-pins-map-wait{position:absolute;left:50%;top:16px;transform:translateX(-50%);z-index:8;
  display:flex;flex-direction:column;gap:2px;align-items:center;padding:8px 14px;box-sizing:border-box;
  border:1px solid var(--dsw-alias-border-l2);border-radius:var(--dsw-radius-md);
  background:var(--dsw-alias-bg-overlay);box-shadow:var(--dsw-elevation-prominent);
  color:var(--dsw-alias-label-secondary);font-size:var(--dsw-font-xxs-12-font-size,12px);
  pointer-events:none}
.dsh-pins-map-wait b{color:var(--dsw-alias-label-primary);font-weight:600}
.dsh-pins-map button:focus-visible,.dsh-pins-map [role="button"]:focus-visible{outline:none;
  box-shadow:0 0 0 2px var(--dsw-alias-bg-base),0 0 0 4px var(--dsw-focus-ring-color,var(--dsw-alias-state-business-primary))}
@media (prefers-reduced-motion:reduce){
  .dsh-pins-map-block,.dsh-pins-map-conv-card,.dsh-pins-map-pin-card,.dsh-pins-map-edge,
  .dsh-pins-map-chip,.dsh-pins-map-badge-btn,.dsh-pins-map-load-more{transition:none}}
      `;
      try {
        const element = document.createElement('style');
        element.setAttribute('data-dsh-pins-style', '');
        element.textContent = css;
        document.head.appendChild(element);
        return () => element.remove();
      } catch (error) {
        console.error('[dsh-pins] style injection failed', error);
        return () => {};
      }
    }

    //#endregion

    //#region floating action bar

    /**
     * Rect of the host's own selection toolbar, when one is on screen.
     *
     * DSH 0.2.2 introduced a shared text-interaction surface (`data-text-interaction-surface`
     * — a public hook, not a hashed class) that hosts the built-in 「引用文本」 action and is
     * placed 8px above the selection: the exact band this plugin's bar used to take.
     * Detecting it lets the bar step out of that band instead of stacking two toolbars over
     * one passage. Anything unexpected — an older build, a hidden surface, a surface whose
     * slot rendered nothing — reads as "no host toolbar", and the bar places itself as it
     * always did.
     */
    function hostInteractionBarRect() {
      const surface = document.querySelector('[data-text-interaction-surface]');
      if (surface === null) return null;
      if (surface.getAttribute('aria-hidden') === 'true') return null;
      if (surface.childElementCount === 0) return null;
      const box = surface.getBoundingClientRect();
      if (box.width < 1 || box.height < 1) return null;
      if (getComputedStyle(surface).visibility === 'hidden') return null;
      return { top: box.top, bottom: box.bottom, left: box.left, right: box.right };
    }

    function Toolbar({ state, onAction, takenTags }) {
      const [tagging, setTagging] = React.useState(false);
      const [draft, setDraft] = React.useState('');
      const [active, setActive] = React.useState(-1);
      const [moved, setMoved] = React.useState(false);
      const [listClosed, setListClosed] = React.useState(false);
      const [composing, setComposing] = React.useState(false);
      const [frozenRows, setFrozenRows] = React.useState([]);
      const inputRef = React.useRef(null);

      // Ranked only while the box is open. The vocabulary is read fresh rather than
      // cached: tags live on pins, and a stale list would offer a tag that was just
      // deleted.
      const filteredRows = tagging ? suggestTags(tagVocabulary(), draft, new Set(takenTags ?? [])) : [];
      // Same rule as the panel's editor, and the same reason it is state: the final input
      // event of an IME may arrive before compositionend, so a ref freeze would survive with
      // nothing left to re-render it.
      const suggestRows = listClosed ? [] : composing ? frozenRows : filteredRows;

      // Mount/unmount in the log: a bar that appears and disappears while the user is
      // still working is exactly what the reason strings are meant to name.
      React.useEffect(() => {
        console.log('[dsh-pins] 浮条出现');
        return () => console.log('[dsh-pins] 浮条消失');
      }, []);

      React.useEffect(() => {
        if (!tagging) return;
        const input = inputRef.current;
        if (!input) return;
        input.focus();
        // Focus is what keeps the tag box usable; if the browser refuses it, the state
        // is wrong rather than the click, so it is worth saying out loud once.
        if (document.activeElement !== input) {
          console.warn('[dsh-pins] 标签输入框没能获得焦点，activeElement =', document.activeElement);
        }
      }, [tagging]);

      const submitTag = () => {
        const tag = normalizeTag(draft);
        // Enter is the one place an empty box is worth mentioning: the user explicitly
        // asked to apply a tag and there is none. Every other button treats an empty box
        // as "no tag" and does its own job.
        if (tag === '') {
          announceHere('先写一个标签名，再按回车');
          return;
        }
        setDraft('');
        setTagging(false);
        onAction({ type: 'tag', tag });
      };

      /**
       * Apply a tag picked from the list, or commit the typed text when none was picked.
       *
       * The bar closes after applying, unlike the card's editor: it is a transient strip
       * anchored to a selection, and staying open would keep the selection hostage.
       */
      const applyTag = (picked) => {
        if (picked === undefined) {
          submitTag();
          return;
        }
        const tag = normalizeTag(picked);
        if (tag === '') {
          submitTag();
          return;
        }
        setDraft('');
        setActive(-1);
        setMoved(false);
        setTagging(false);
        onAction({ type: 'tag', tag });
      };

      /**
       * The tag typed so far, or `undefined` when there is nothing usable.
       *
       * An empty or punctuation-only box is deliberately *not* an error: the user may
       * have opened it by accident, or simply not filled it in, and the click they then
       * make still means what it says. Only a real tag is carried into the action.
       */
      const pendingTag = () => {
        const tag = normalizeTag(draft);
        return tag === '' ? undefined : tag;
      };

      /** Run an action, then clear the tag box: whatever it meant, it has been used. */
      const runAction = (build) => {
        setDraft('');
        setTagging(false);
        onAction(build(pendingTag()));
      };

      const buttons = [];

      // One flat row: every action the selection supports is visible at once, so
      // "pin and quote" is never hidden behind opening the tag box first. The tag box
      // is an optional extra *inline* control, not a second level of the bar.
      buttons.push(
        state.pinned
          ? h(
              'button',
              { key: 'unpin', type: 'button', title: '取消这段的固定', onClick: () => runAction(() => ({ type: 'unpin' })) },
              '取消',
            )
          : h(
              'button',
              {
                key: 'pin',
                type: 'button',
                'data-primary': '',
                title:
                  state.relation === 'merge'
                    ? '与已固定的片段重叠：固定后并成一段，不会新增第二条'
                    : state.relation === 'contained'
                      ? '这段已经在一条固定片段里了；点击会标出那一条'
                      : state.relation === 'refuse'
                        ? '与一条没有原始区间的旧片段重叠：需要先取消那一条'
                        : state.truncated
                          ? `超过 ${MAX_CHARS} 字，固定前 ${MAX_CHARS} 字`
                          : '固定这段文字到右侧栏',
                onClick: () => runAction((tag) => (tag === undefined ? { type: 'pin' } : { type: 'tag', tag })),
              },
              state.relation === 'merge'
                ? '并入固定'
                : state.relation === 'contained'
                  ? '已包含'
                  : state.relation === 'refuse'
                    ? '重叠'
                    : '固定',
            ),
      );

      buttons.push(
        h(
          'button',
          {
            key: 'addtag',
            type: 'button',
            'data-on': tagging ? '' : undefined,
            title: tagging ? '收起标签输入框' : '展开标签输入框（可加标签，也可以什么都不填）',
            onClick: () => setTagging((value) => !value),
          },
          '标签',
        ),
      );

      if (tagging) {
        buttons.push(
          h('input', {
            key: 'tag',
            ref: inputRef,
            value: draft,
            placeholder: '标签，回车',
            role: 'combobox',
            'aria-autocomplete': 'list',
            'aria-expanded': suggestRows.length > 0 ? 'true' : 'false',
            'aria-controls': 'dsh-pins-suggest-bar',
            'aria-activedescendant':
              active >= 0 && suggestRows[active] ? `dsh-pins-suggest-bar-${active}` : undefined,
            onChange: (event) => {
              setDraft(event.target.value);
              setActive(-1);
              setMoved(false);
              setListClosed(false);
              if (event.nativeEvent?.isComposing !== true) setComposing(false);
            },
            onCompositionStart: () => {
              setComposing(true);
              setFrozenRows(suggestRows);
            },
            onCompositionEnd: () => setComposing(false),
            onKeyDown: (event) =>
              tagKeyDown(event, {
                rows: suggestRows,
                active,
                moved,
                listClosed,
                onActive: setActive,
                onMoved: setMoved,
                onCloseList: setListClosed,
                onSubmit: applyTag,
                onEscape: () => setTagging(false),
              }),
          }),
          h(TagSuggest, {
            key: 'tag-suggest',
            idPrefix: 'dsh-pins-suggest-bar',
            rows: suggestRows,
            active,
            maxRows: SUGGEST_ROWS_BAR,
            onPick: applyTag,
            onHover: setActive,
          }),
          normalizeTag(draft) !== '' && !listClosed
            ? h(
                'button',
                {
                  key: 'tag-create',
                  type: 'button',
                  className: 'dsh-pins-create',
                  tabIndex: -1,
                  title: `创建新标签 #${normalizeTag(draft)}（回车也可以）`,
                  onMouseDown: (event) => {
                    event.preventDefault();
                    applyTag();
                  },
                },
                `创建 #${normalizeTag(draft)}`,
              )
            : null,
        );
      }

      // Quote helpers carry the tag along exactly like "固定" does, so a tag typed and
      // then applied through any of the three actions lands the same way.
      buttons.push(
        h(
          'button',
          {
            key: 'pinquote',
            type: 'button',
            title: '固定这段并把引用放进输入框（写了标签就一起打上）',
            onClick: () => runAction((tag) => ({ type: 'quote', tag, alsoPin: true })),
          },
          '固定并引用',
        ),
      );
      buttons.push(h('span', { key: 'sep', className: 'sep' }));
      // The quote goes into the composer as a self-contained quote block, so it needs
      // no lifetime and no pointer that could rot; pinning is a separate, deliberate step.
      buttons.push(
        h(
          'button',
          {
            key: 'quote',
            type: 'button',
            className: 'btn-quote',
            title: '把这段作为引用放进输入框（不固定，发送后就随消息一起存在）',
            onClick: () => runAction(() => ({ type: 'quote' })),
          },
          '引用',
        ),
      );
      buttons.push(
        h(
          'button',
          { key: 'copy', type: 'button', title: '只复制到剪贴板', onClick: () => runAction(() => ({ type: 'copy' })) },
          '复制',
        ),
      );

      const rect = state.rect;
      // The bar grows when the tag box or its suggestion list opens, so its own height is
      // part of the placement — a constant 40px put the list off-screen. The list height is
      // exact (rows x row height + padding); the toolbar rows are estimated and then
      // clamped, because they wrap and their height depends on their content.
      const listHeight =
        suggestRows.length > 0 ? Math.min(suggestRows.length, SUGGEST_ROWS_BAR) * SUGGEST_ROW_HEIGHT + 6 : 0;
      const barHeight = TOOLBAR_HEIGHT + (tagging ? 30 : 0) + listHeight;
      /**
       * Where the bar goes: **below the selection** first.
       *
       * DSH 0.2.2 added its own selection toolbar (「引用文本」) through the shared
       * text-interaction surface, and it claims the 8px band above the selection — the spot
       * this bar used to take. Going below keeps both reachable. When the host had to fall
       * back below too (a selection near the top of the window), ours slips under it rather
       * than covering it. Above stays as the last resort for a selection pinned to the
       * bottom edge, where below would be off-screen.
       */
      const placeBar = () => {
        const gap = 8;
        const floor = window.innerHeight - gap;
        const below = rect.bottom + gap;
        const above = rect.top - gap - barHeight;
        const host = hostInteractionBarRect();
        const taken = (top) => host !== null && top < host.bottom + gap && top + barHeight > host.top - gap;
        if (below + barHeight <= floor && !taken(below)) return below;
        if (above >= gap && !taken(above)) return above;
        if (host !== null && host.bottom + gap + barHeight <= floor) return host.bottom + gap;
        // Every band is taken: keep the bar on screen rather than half outside it.
        return Math.max(gap, Math.min(below, floor - barHeight));
      };
      const top = rect ? placeBar() : 8;
      const left = rect ? Math.max(8, Math.min(rect.left + rect.width / 2 - TOOLBAR_WIDTH / 2, window.innerWidth - TOOLBAR_WIDTH - 8)) : 8;

      return h(
        'div',
        {
          className: 'dsh-pins-bar',
          'data-dsh-pins-bar': '',
          style: { top: `${Math.max(8, Math.round(top))}px`, left: `${Math.round(left)}px` },
          onMouseDown: (event) => event.preventDefault(),
          // Focus leaving the bar closes the tag box. Moving focus between the bar's own
          // buttons keeps it open; anything else means the user went elsewhere.
          onBlur: (event) => {
            if (event.currentTarget.contains(event.relatedTarget)) return;
            console.log('[dsh-pins] 标签输入框收起：焦点离开浮条');
            setTagging(false);
          },
        },
        buttons,
      );
    }

    /**
     * The frame-wide selection watcher and its floating bar.
     *
     * The selection is re-read on `selectionchange`, not on `mouseup`: a selection
     * change is the event that always carries the new range, and `mouseup` alone
     * misses keyboard selection. The bar's own `mousedown` is prevented so
     * pressing it never clears the selection it acts on.
     */
    /**
     * The action bar for a passage under the pointer.
     *
     * Lives in the root overlay rather than in the transcript: a `::highlight` region has no
     * element to attach a handler to, so this bar can only be a layer the plugin owns. It is
     * positioned at the point where the pointer entered the passage — there is no selection
     * here, the passage was filed earlier and the user is merely pointing at it.
     */
    function PinHoverBar({ context, showPanel, say }) {
      const [hover, setHover] = React.useState(null);
      const [tagging, setTagging] = React.useState(false);
      const [draft, setDraft] = React.useState('');
      const [active, setActive] = React.useState(-1);
      const [moved, setMoved] = React.useState(false);
      const [closed, setClosed] = React.useState(false);
      const [composing, setComposing] = React.useState(false);
      const [frozen, setFrozen] = React.useState([]);

      React.useEffect(() => {
        const onHover = (event) => {
          setHover(event.detail ?? null);
          // The bar is about one passage at a time: a new target starts a new conversation.
          setTagging(false);
          setDraft('');
          setActive(-1);
          setMoved(false);
          setClosed(false);
        };
        PINS_EVENTS.addEventListener('pin-hover', onHover);
        return () => PINS_EVENTS.removeEventListener('pin-hover', onHover);
      }, []);

      const pin = React.useMemo(() => {
        if (!hover) return null;
        return store.list(hover.sessionId).find((each) => each.id === hover.pinId) ?? null;
      }, [hover]);

      const taken = new Set(pin?.tags ?? []);
      const filtered = tagging ? suggestTags(tagVocabulary(), draft, taken) : [];
      const rows = closed ? [] : composing ? frozen : filtered;

      if (!hover || !pin) return null;

      const sessionId = hover.sessionId;
      const unpin = () => {
        store.remove(sessionId, pin.id);
        scheduleMarkers(false);
        // Drop the focus highlight with the record: a stale Range would keep painting a
        // passage that no longer exists until the pointer happened to move again.
        clearPinHover();
        say('已取消固定');
      };
      const quote = () => {
        const anchor = { ...pin.anchor, sessionId: String(sessionId) };
        const origin = pinOrigin(pin, readSessionTitle(context, sessionId));
        void requestQuote(anchor, pin.text ?? '', origin, false, undefined, showPanel).then((outcome) => {
          if (outcome.ok) say('把引用放进输入框');
          else say(`引用失败：${outcome.message ?? outcome.reason ?? '未知原因'}`, 'error');
        });
      };
      const copy = () => {
        const text = pin.text ?? '';
        let written = null;
        try {
          written = navigator.clipboard?.writeText?.(text) ?? null;
        } catch {
          written = null;
        }
        if (written && typeof written.then === 'function') {
          // Report the write only after it resolved: announcing a copy that never happened is
          // the exact lie this plugin spent a release removing.
          written.then(
            () => say('已复制这段文字'),
            () => say('复制失败：浏览器拒绝了剪贴板', 'error'),
          );
        } else {
          say('这个浏览器不提供剪贴板，没能复制', 'error');
        }
      };
      const addTag = (picked) => {
        const name = normalizeTag(picked === undefined ? draft : picked);
        if (name === '') {
          say('标签名不能只有 # 或空格', 'info');
          return;
        }
        const added = store.addTag(sessionId, pin.id, name);
        setDraft('');
        setActive(-1);
        setMoved(false);
        setClosed(false);
        if (added === false) say(`已经有 #${name} 这个标签了`);
        else say(`已给这段加上 #${name}`);
      };

      const marks = Array.isArray(hover.marks) ? hover.marks : [];
      const estimated = tagging ? 240 : 250;
      const left = Math.max(8, Math.min(hover.x + 12, window.innerWidth - estimated - 8));
      const top = hover.y - 46 < 8 ? hover.y + 20 : hover.y - 46;

      return h(
        React.Fragment,
        null,
        marks.map((mark, index) =>
          h('div', {
            key: `dsh-pins-edge-${index}`,
            className: 'dsh-pins-hover-edge',
            style: {
              left: `${Math.round(mark.x - 1)}px`,
              top: `${Math.round(mark.y)}px`,
              height: `${Math.round(mark.height)}px`,
            },
          }),
        ),
        h(
          'div',
          {
            className: 'dsh-pins-hoverbar',
            'data-dsh-pins': '',
            style: { left: `${Math.round(left)}px`, top: `${Math.round(top)}px` },
          },
          tagging
            ? [
                h('input', {
                  key: 'tag-input',
                  autoFocus: true,
                  value: draft,
                  placeholder: '标签，回车',
                  role: 'combobox',
                  'aria-autocomplete': 'list',
                  'aria-expanded': rows.length > 0 ? 'true' : 'false',
                  onChange: (event) => {
                    setDraft(event.target.value);
                    setActive(-1);
                    setMoved(false);
                    setClosed(false);
                    if (event.nativeEvent?.isComposing !== true) setComposing(false);
                  },
                  onCompositionStart: () => {
                    setComposing(true);
                    setFrozen(rows);
                  },
                  onCompositionEnd: () => setComposing(false),
                  onKeyDown: (event) =>
                    tagKeyDown(event, {
                      rows,
                      active,
                      moved,
                      listClosed: closed,
                      onActive: setActive,
                      onMoved: setMoved,
                      onCloseList: setClosed,
                      onSubmit: addTag,
                      onEscape: () => {
                        setTagging(false);
                        setDraft('');
                      },
                    }),
                }),
                h('button', {
                  key: 'tag-done',
                  type: 'button',
                  title: '收起标签输入',
                  onClick: () => {
                    setTagging(false);
                    setDraft('');
                  },
                }, '完成'),
              ]
            : [
                h('button', { key: 'unpin', type: 'button', title: '取消固定这一段', onClick: unpin }, '取消固定'),
                h('span', { key: 'sep1', className: 'sep' }),
                h('button', { key: 'quote', type: 'button', title: '把引用放进输入框', onClick: quote }, '引用'),
                h('button', { key: 'tag', type: 'button', title: '给这段加标签', onClick: () => setTagging(true) }, '标签'),
                h('span', { key: 'sep2', className: 'sep' }),
                h('button', { key: 'copy', type: 'button', title: '复制这段文字', onClick: copy }, '复制'),
              ],
          tagging
            ? h(TagSuggest, {
                idPrefix: 'dsh-pins-hover-suggest',
                rows,
                active,
                maxRows: SUGGEST_ROWS_BAR,
                onPick: addTag,
                onHover: setActive,
              })
            : null,
        ),
      );
    }

    function FloatingActions({ context }) {

      const [state, setState] = React.useState(null);
      const [notice, setNotice] = React.useState('');
      const [noticeIsError, setNoticeIsError] = React.useState(false);
      const stateRef = React.useRef(null);
      const actionRef = React.useRef(() => {});
      stateRef.current = state;

      // Which toolbar(s) to show. The setting lives in the settings tab; this reads it and
      // re-renders on change, so switching takes effect without a page reload.
      const [mode, setModeState] = React.useState(barMode);
      React.useEffect(() => {
        const onChange = () => setModeState(barMode);
        PINS_EVENTS.addEventListener('bar-mode', onChange);
        return () => PINS_EVENTS.removeEventListener('bar-mode', onChange);
      }, []);

      // Late-bound so the notice effect below can call `say` without being re-created.
      const sayRef = React.useRef(() => {});

      const liveSession = React.useCallback(() => {
        try {
          const mounted = context?.get?.('sidebarRight')?.mounted?.getSnapshot?.() ?? null;
          if (mounted) return mounted;
        } catch {
          /* the sidebar service may be absent; the list below is the fallback */
        }
        // `mounted` is the on-screen Session, and it is legitimately empty while a global
        // panel covers the main column. A selection can only come from the conversation
        // though, so that is not a reason to refuse the action — the Session the
        // conversation is showing is the one to use.
        try {
          const current = context?.get?.('sessions')?.list?.getSnapshot?.()?.current;
          if (current) return current;
        } catch {
          /* no list either: the bar will report that it cannot act */
        }
        return null;
      }, [context]);

      const [sessionId, setSessionId] = React.useState(() => liveSession());

      React.useEffect(() => {
        /** The session the bar should act on: the on-screen one, else the conversation's. */
        const sync = () => {
          const next = liveSession();
          setSessionId(next);
          setMarkedSession(next);
        };
        let service = null;
        try {
          service = context?.get?.('sidebarRight') ?? null;
        } catch {
          service = null;
        }
        sync();
        // Following the sidebar's published Session keeps the marks in step with what is
        // on screen; without that service the fallback above is still enough to act.
        if (!service?.mounted?.subscribe) {
          console.warn('[dsh-pins] sidebarRight.mounted 不可用：改为按当前会话工作');
          return undefined;
        }
        return service.mounted.subscribe(sync);
      }, [context, liveSession]);

      // A new pin (from anywhere, including the panel) redraws the marks.
      // A pin changed: redraw the marks, without pretending the DOM moved.
      React.useEffect(() => store.subscribe(() => scheduleMarkers(false)), []);

      // Two kinds of message share this one surface. An `info` notice is a confirmation
      // and may leave on a timer; an `error` notice is the only account of something that
      // failed, so it stays until another notice replaces it or the user closes it — a
      // failure that leaves before it is read is the same as one never shown.
      const noticeTimer = React.useRef(0);
      const say = React.useCallback((text, kind = 'info') => {
        // A pending confirmation timer must not cut a new error short.
        window.clearTimeout(noticeTimer.current);
        setNotice(text);
        setNoticeIsError(kind === 'error');
        if (kind !== 'error') noticeTimer.current = window.setTimeout(() => setNotice(''), 3200);
      }, []);
      sayRef.current = say;

      // A notice raised by a click in the bar belongs next to the selection, not in the
      // panel: the bar acts on a passage, and the panel may not be open at all.
      React.useEffect(() => {
        const onNotice = (event) => {
          if (event.detail?.surface !== 'floating') return;
          sayRef.current(
            String(event.detail?.text ?? ''),
            event.detail?.kind === 'error' ? 'error' : 'info',
          );
        };
        PINS_EVENTS.addEventListener('notice', onNotice);
        return () => PINS_EVENTS.removeEventListener('notice', onNotice);
      }, []);

      /**
       * The one way the bar leaves.
       *
       * A bar that vanishes on its own is the hardest kind of defect to chase, because
       * every close path looks innocent in isolation — so every close still names its
       * reason, in the console.
       *
       * It used to say so **on screen** as well whenever the bar had been up for less than
       * a second and a half, with a line asking the user to send that sentence in. That was
       * an instrument for finding which path was firing, and the paths are all known now.
       * What was left was a toast on the most ordinary gesture there is — select, then
       * click elsewhere — telling the user to do homework. A notice that appears during
       * normal use is how people learn to ignore notices.
       */
      const dismissBar = React.useCallback((reason) => {
        console.log(`[dsh-pins] 收起浮条：${reason}`);
        setState(null);
      }, []);

      const accept = React.useCallback(
        (range) => {
          if (!range) return;
          try {
            if (isOwnUi(range.startContainer) || isOwnUi(range.endContainer)) return;
            const anchor = readAnchor(range);
            if (!anchor.ok) {
              // A selection the reader rejects is normal while the pointer moves; only
              // report it when a bar was actually up.
              if (stateRef.current) dismissBar(`选区读不出来（${anchor.reason}）`);
              return;
            }
            const rect = range.getBoundingClientRect();
            const target = liveSession();
            const pinned = target ? Boolean(findExistingPin(store, target, anchor.anchor)) : false;
            // Say what the click will do before it happens: a merge is a change to an existing
            // passage, and discovering that only from the result notice is too late.
            const relation =
              target && !pinned
                ? planMerge(store.list(target), { ...anchor.anchor, sessionId: String(target) }).kind
                : 'none';
            setState({
              anchor: anchor.anchor,
              text: anchor.text,
              truncated: anchor.truncated,
              rect: { top: rect.top, bottom: rect.bottom, left: rect.left, width: Math.max(1, rect.width) },
              pinned,
              relation,
            });
          } catch (error) {
            // A selection may be read while its nodes are being replaced (streaming
            // markdown); never let that escape an event listener.
            console.error('[dsh-pins] 读取选区失败', error);
            dismissBar('读选区时抛异常');
          }
        },
        [liveSession, dismissBar],
      );

      /**
       * Reveal the panel, and report the reason when it cannot be revealed.
       *
       * The Sidebar's `openTab` throws for the two conditions a plugin can hit —
       * no registered kind, and no Session on screen — and a silent failure here
       * would leave the user with a recorded pin and no way to see it.
       */
      const showPanel = React.useCallback(() => {
        let service = null;
        try {
          service = context?.get?.('sidebarRight') ?? null;
        } catch (error) {
          console.error('[dsh-pins] 取 sidebarRight 失败', error);
        }
        if (!service || typeof service.openTab !== 'function') {
          return '右侧栏服务不可用，请从右栏手动打开「固定片段」';
        }
        try {
          service.openTab(TAB_KIND);
          return '';
        } catch (error) {
          console.error('[dsh-pins] openTab 失败', error);
          return `打不开右侧栏：${String(error?.message ?? error)}`;
        }
      }, [context]);

      const onAction = React.useCallback(
        (action) => {
          const current = stateRef.current;
          if (!current) return;

          if (action.type === 'copy') {
            // The bar vanishing looks the same whether the copy worked or not; say which.
            const written = navigator.clipboard?.writeText?.(current.text);
            if (written && typeof written.then === 'function') {
              written.then(
                () => say('已复制这段文字'),
                () => say('复制失败：浏览器不允许写剪贴板', 'error'),
              );
            } else {
              say('复制失败：这个浏览器不支持写剪贴板', 'error');
            }
            dismissBar('复制之后');
            return;
          }

          const target = liveSession();
          if (!target) {
            say('这个对话还没进入会话上下文，暂时无法固定', 'error');
            return;
          }

          if (action.type === 'quote') {
            // The composer is a session-scoped surface the bar cannot reach; the panel
            // performs the insertion (and the pin, when the gesture carries a tag) and
            // reports back. `showPanel` rides along as the wake-up: quoting is the one
            // gesture that cannot work while the panel has never been mounted, so opening
            // the sidebar is part of the action rather than homework for the user.
            const anchor = { ...current.anchor, sessionId: String(target) };
            const already = findExistingPin(store, target, anchor);
            const origin = already ? pinOrigin(already, readSessionTitle(context, target)) : '';
            dismissBar(action.alsoPin === true ? '固定并引用之后' : '引用之后');
            void requestQuote(anchor, current.text, origin, action.alsoPin === true, action.tag, showPanel).then((outcome) => {
              const pinned = action.alsoPin === true ? '已固定并' : '';
              if (outcome.ok && outcome.viaClipboard) say(`${pinned}把引用复制到了剪贴板（输入框不可用）`);
              else if (outcome.ok) say(`${pinned}把引用放进输入框`);
              // Nothing claims a clipboard copy here: this path never writes one, and saying
              // so left the user with an empty clipboard and a notice that insisted otherwise.
              else say(`引用失败：${outcome.message ?? outcome.reason ?? '未知原因'}`, 'error');
            });
            return;
          }

          if (action.type === 'unpin') {
            const existing = findExistingPin(store, target, current.anchor);
            if (existing) store.remove(target, existing.id);
            dismissBar('取消固定之后');
            say(existing ? '已取消固定' : '这一段本来就没有固定');
            return;
          }

          if (action.type === 'pin' || action.type === 'tag') {
            let record = null;
            let tagAdded = null;
            let merged = null;
            try {
              // Whether this passage is already pinned is an identity question, not a
              // distance question: a nearby pin in the same message is a different
              // passage, and treating it as the same one made a new selection attach its
              // tag to the previous pin. Only an exact passage matches.
              const existing = findExistingPin(store, target, current.anchor);
              if (existing) {
                record = existing;
              } else {
                // Overlapping a filed passage is no longer refused: it merges. The plan decides
                // the outcome, and every outcome is said out loud instead of guessed.
                const plan = planMerge(store.list(target), { ...current.anchor, sessionId: String(target) });
                if (plan.kind === 'refuse') {
                  dismissBar('这段和已固定的片段重叠');
                  say('这段和已固定的片段重叠，已在右侧标出那一条', 'info');
                  PINS_EVENTS.dispatchEvent(new CustomEvent('chip-reveal', { detail: { pinId: plan.blocked.id } }));
                  return;
                }
                if (plan.kind === 'contained') {
                  dismissBar('已经固定在更长的片段里');
                  say('这段已经包含在一条固定片段里了');
                  PINS_EVENTS.dispatchEvent(new CustomEvent('chip-reveal', { detail: { pinId: plan.pin.id } }));
                  return;
                }
                if (plan.kind === 'merge') {
                  merged = commitMerge(target, plan, current.anchor);
                  if (!merged) {
                    dismissBar('原文在这几帧里变了');
                    say('没能合并：原文刚刚变了，请重新选择这一段', 'error');
                    return;
                  }
                  record = merged.record;
                } else {
                  record = store.add(target, {
                    // `text` is the display form (line breaks kept); the normalized quote the
                    // locator and search use is derived from `anchor.rawQuote` on read.
                    text: current.text,
                    tags: [],
                    anchor: { ...current.anchor, sessionId: String(target) },
                  });
                }
              }
              if (action.type === 'tag') {
                // Adding never removes, so a repeat reports itself instead of
                // silently detaching the label.
                tagAdded = store.addTag(target, record.id, action.tag);
              }
            } catch (error) {
              console.error('[dsh-pins] 保存固定失败', error);
              say(`保存失败：${String(error?.message ?? error)}`, 'error');
              return;
            }
            dismissBar(action.type === 'tag' ? '固定并打标签之后' : '固定之后');
            scheduleMarkers(false);
            if (action.type === 'tag' && tagAdded === false) {
              say(`已经有 #${action.tag} 这个标签了`);
              return;
            }
            if (store.lastPersisted === false) {
              const status = store.storageStatus();
              say(status.error || '保存失败：这条没有写入本地存储', 'error');
              return;
            }
            const count = store.count(target);
            const panelProblem = showPanel();
            // Truncation is reported here, at the moment it happens, rather than as a
            // standing badge on the card. A badge cannot tell "this text was cut" from
            // "this text is a fragment of its paragraph" — that is what `partial` means,
            // and it is true for nearly every passage that is not a whole paragraph — so
            // the badge fired on ordinary pins. The moment of capture is also the only
            // moment the number is useful: it is when the user decides whether to keep it.
            const cut = current.truncated === true ? `，超过 ${MAX_CHARS} 字只存了前 ${MAX_CHARS} 字` : '';
            // A merge is a change to an existing passage, not a new pin: say what happened to it
            // instead of reporting the session's total again.
            if (merged) {
              const absorbed = merged.absorbed > 0 ? `并入 ${merged.absorbed} 条固定后，` : '';
              const note = merged.truncated ? `，超过 ${MAX_CHARS} 字只存了前 ${MAX_CHARS} 字` : '';
              say(
                `${absorbed}这一段现在是 ${record.text.length} 字${note}${panelProblem !== '' ? ` · ${panelProblem}` : ''}`,
                panelProblem !== '' ? 'error' : 'info',
              );
              return;
            }
            say(
              panelProblem !== ''
                ? `已固定 ${count} 条${cut} · ${panelProblem}`
                : `已固定 ${count} 条（原文已加标记）${cut}`,
              // the pin itself landed; only the panel failed to open
              panelProblem !== '' ? 'error' : 'info',
            );
          }
        },
        [liveSession, say, showPanel, dismissBar],
      );
      actionRef.current = onAction;

      React.useEffect(() => {
        /** Whether the user has the bar in hand: focus inside it, or a live tag box. */
        const barInUse = () => {
          try {
            const active = document.activeElement;
            if (active && active.closest?.('[data-dsh-pins-bar]')) return true;
            const bar = document.querySelector('[data-dsh-pins-bar]');
            if (bar && bar.contains(document.activeElement)) return true;
          } catch {
            /* fall through to "not in use" */
          }
          return false;
        };
        // Reading a selection walks the selected text twice and re-renders the bar, and
        // `selectionchange` fires several times per pointer move while dragging. Two changes
        // keep the drag itself cheap:
        //   1. reads are coalesced to one per animation frame;
        //   2. while the pointer is down nothing is read at all — the bar appears on release,
        //      which is when it is actually useful.
        let dragging = false;
        let readFrame = 0;
        const readNow = () => {
          readFrame = 0;
          const range = dom.range();
          if (range) accept(range);
        };
        const onSelectionChange = () => {
          if (dragging) return;
          const range = dom.range();
          if (range) {
            if (readFrame === 0) readFrame = window.requestAnimationFrame(readNow);
            return;
          }
          if (!stateRef.current) return;
          // A tag box that is being typed into must survive a late, collapsed
          // selectionchange: that event is a side effect of focus moving, not the user
          // abandoning the passage.
          if (barInUse()) {
            console.log('[dsh-pins] 选区没了，但浮条正在被操作，保留');
            return;
          }
          dismissBar('选区没了（点了别处或浏览器清了选区）');
        };
        const onPointerDown = (event) => {
          if (event.button !== 0) return;
          // Pressing inside a bar means "use it", not "start selecting". The bar carries
          // `data-dsh-pins-bar` rather than `data-dsh-pins`, so `isOwnUi` alone missed it — and
          // dismissing the bar on its own button press is why its buttons stopped responding:
          // the click never landed, because the target was gone.
          if (isOwnUi(event.target)) return;
          if (event.target?.closest?.('[data-dsh-pins-bar],.dsh-pins-hoverbar')) return;
          dragging = true;
          // A fresh drag replaces the old selection; leaving the old bar up with stale content
          // is worse than closing it for the moment the drag lasts.
          if (stateRef.current) dismissBar('重新划选');
        };
        const onPointerUp = () => {
          if (!dragging) return;
          dragging = false;
          const range = dom.range();
          if (range) accept(range);
        };
        const onPointerCancel = () => {
          dragging = false;
        };
        const onKeyDown = (event) => {
          // The tag box runs its own Escape chain (close the list, then the box). This
          // listener is in the capture phase, so acting here first collapsed both steps into
          // one and the box vanished on the first press.
          if (event.target?.closest?.('.dsh-pins-bar input')) return;
          if (event.key === 'Escape' && stateRef.current) {
            dismissBar('按了 Esc');
            return;
          }
          if (shortcutOn && event.altKey && !event.ctrlKey && !event.metaKey && (event.key === 'p' || event.key === 'P')) {
            if (!stateRef.current) return;
            event.preventDefault();
            actionRef.current({ type: stateRef.current.pinned ? 'unpin' : 'pin' });
          }
        };
        const onBlur = () => {
          // A pointer released outside the window never delivers pointerup here; without
          // this the reader would stay disabled until the next click.
          dragging = false;
          if (!stateRef.current) return;
          let active = '（读不到焦点）';
          try {
            const focused = document.activeElement;
            if (focused) {
              const inside = focused.closest?.('[data-dsh-pins-bar]') !== null && focused.closest?.('[data-dsh-pins-bar]') !== undefined;
              const tag = focused.tagName.toLowerCase();
              const cls = focused.className ? `.${String(focused.className).slice(0, 40)}` : '';
              active = `${tag}${cls}${inside ? ' [浮条内]' : ''}`;
            } else {
              active = '（无）';
            }
          } catch {
            /* the log is best-effort */
          }
          dismissBar(`窗口失去焦点，当时的焦点在 ${active}`);
        };
        // The bar is anchored to a rectangle measured once. Scrolling or resizing moves
        // that rectangle out from under it, and a bar floating next to the wrong line is
        // worse than no bar, so it leaves instead of pointing at nothing. The scroll
        // listener is in the capture phase because the conversation scrolls inside its
        // own container, and scroll events do not bubble.
        const onScrollOrResize = () => {
          if (!stateRef.current) return;
          dismissBar('页面滚动或窗口缩放了');
        };
        document.addEventListener('selectionchange', onSelectionChange);
        document.addEventListener('pointerdown', onPointerDown, true);
        document.addEventListener('pointerup', onPointerUp, true);
        document.addEventListener('pointercancel', onPointerCancel, true);
        document.addEventListener('keydown', onKeyDown, true);
        document.addEventListener('scroll', onScrollOrResize, true);
        window.addEventListener('blur', onBlur);
        window.addEventListener('resize', onScrollOrResize);
        return () => {
          document.removeEventListener('selectionchange', onSelectionChange);
          document.removeEventListener('pointerdown', onPointerDown, true);
          document.removeEventListener('pointerup', onPointerUp, true);
          document.removeEventListener('pointercancel', onPointerCancel, true);
          window.cancelAnimationFrame(readFrame);
          document.removeEventListener('keydown', onKeyDown, true);
          document.removeEventListener('scroll', onScrollOrResize, true);
          window.removeEventListener('blur', onBlur);
          window.removeEventListener('resize', onScrollOrResize);
        };
      }, [accept, dismissBar]);

      // Tags already on the passage under the bar, so the suggestion list can mark them
      // instead of offering an add that would be a no-op.
      const takenTags = React.useMemo(() => {
        if (!state) return [];
        const target = liveSession();
        if (!target) return [];
        const existing = findExistingPin(store, target, state.anchor);
        return (existing && existing.tags) || [];
      }, [state, liveSession]);

      return h(
        React.Fragment,
        null,
        state && mode !== 'official' ? h(Toolbar, { state, onAction, takenTags }) : null,
        h(ReturnPill, { context }),
        // The pointer path shares this overlay with the selection bar: both answer "what can
        // I do with this text", and splitting them across layers would double the dismissal
        // logic for no gain.
        h(PinHoverBar, { context, showPanel, say }),
        notice !== ''
          ? h(
              'div',
              {
                // an error interrupts a screen reader; a confirmation waits its turn
                className: noticeIsError ? 'dsh-pins-note is-error' : 'dsh-pins-note',
                role: noticeIsError ? 'alert' : 'status',
                'aria-live': noticeIsError ? 'assertive' : 'polite',
              },
              h('span', { className: 'note-text' }, notice),
              noticeIsError
                ? h(
                    'button',
                    {
                      type: 'button',
                      className: 'note-x',
                      'aria-label': '关闭提示',
                      onClick: () => setNotice(''),
                    },
                    '✕',
                  )
                : null,
            )
          : null,
      );
    }

    /** The "back to the pins" affordance, shown for a few seconds after a jump. */
    function ReturnPill({ context }) {
      const [visible, setVisible] = React.useState(false);
      const timerRef = React.useRef(null);

      React.useEffect(() => {
        const show = () => {
          setVisible(true);
          window.clearTimeout(timerRef.current);
          timerRef.current = window.setTimeout(() => setVisible(false), 6000);
        };
        PINS_EVENTS.addEventListener('jump', show);
        return () => {
          window.clearTimeout(timerRef.current);
          PINS_EVENTS.removeEventListener('jump', show);
        };
      }, []);

      if (!visible) return null;
      return h(
        'button',
        {
          type: 'button',
          className: 'dsh-pins-return',
          onClick: () => {
            try {
              context?.get?.('sidebarRight')?.openTab?.(TAB_KIND);
            } catch (error) {
              console.error('[dsh-pins] openTab failed', error);
            }
          },
        },
        '回到固定片段',
      );
    }

    //#endregion

    //#region tags

    /** One-line explanation shown inside a tag manager panel. */
    const TAG_MANAGER_HINT = '点标签名或右侧垃圾桶都能删除这个标签（只删标签，片段本身不会删）';

    /**
     * Interaction guard for the pin card.
     *
     * Collapsing an editor on `blur` looks right and is not: `relatedTarget` is null
     * whenever focus moves to something that cannot take focus (a chip, a hint line,
     * a plain row), so every such click was read as "focus left the box" and closed
     * it — which is why clicking a chip to delete it destroyed the editor instead.
     * Preventing the default of `mousedown` keeps the input focused for any click
     * inside the card without suppressing the click itself, so the click handlers
     * still run and the editor stays open until the user leaves the card.
     */
    const CARD_GUARD = {
      onMouseDown: (event) => {
        const editor = event.currentTarget.querySelector('.tagrow');
        if (!editor || !editor.contains(event.target)) return;
        // The input keeps its own click. Preventing the default is what keeps focus while a
        // chip or the trash inside the editor is clicked — but applying it to the input
        // itself made a blurred editor impossible to click back into: the browser never got
        // to focus it, so the box looked dead.
        if (event.target.closest?.('input, textarea')) return;
        event.preventDefault();
      },
    };

    /**
     * The same guard for the panel's own interactive rows: keeping focus is what
     * lets a user click a tag name or a trash button without the surrounding
     * surface reacting as if focus had left.
     */
    const MGR_GUARD = {
      onMouseDown: (event) => event.preventDefault(),
    };

    /** Remembered height of the panel-level tag manager, in px. */
    const PANEL_HEIGHT_KEY = 'dsh-pins/tagmgr-height';
    const PANEL_HEIGHT_MIN = 96;
    const PANEL_HEIGHT_MAX = 420;

    function clampPanelManagerHeight(value) {
      const ceiling = Math.min(PANEL_HEIGHT_MAX, Math.round(window.innerHeight * 0.6));
      const floor = Math.min(PANEL_HEIGHT_MIN, ceiling);
      return Math.max(floor, Math.min(value, ceiling));
    }

    function readPanelManagerHeight() {
      const saved = readJson(PANEL_HEIGHT_KEY, null);
      const value = typeof saved === 'number' && Number.isFinite(saved) ? saved : 200;
      return clampPanelManagerHeight(value);
    }

    /**
     * Report something inside the panel.
     *
     * `kind: 'error'` marks a message the user must not miss: the panel keeps it until the
     * next notice replaces it instead of retiring it on a timer.
     */
    function announce(text, kind = 'info') {
      PINS_EVENTS.dispatchEvent(new CustomEvent('notice', { detail: { text, surface: 'panel', kind } }));
    }

    /**
     * Report something next to the selection instead of inside the panel.
     *
     * The bar acts on a passage, not on the panel, and the panel may not even be open —
     * a notice about the bar that only lands there is a notice the user never sees.
     * Anything a click in the bar produces therefore goes to the floating surface.
     */
    function announceHere(text, kind = 'info') {
      PINS_EVENTS.dispatchEvent(new CustomEvent('notice', { detail: { text, surface: 'floating', kind } }));
    }

    /**
     * One row per matching tag, under the input being typed into.
     *
     * Rendered **in flow**, never as a popover: the panel's list scrolls and anything
     * absolutely positioned inside it is clipped, while the floating bar is a wrapped flex
     * row where a popover would need coordinate maths that goes stale on scroll. Growing
     * the container is the honest layout, and it keeps the list inside the same scroll
     * container as the input.
     *
     * Optical alignment rather than mathematical: row text is inset 3 + 6 = 9px to match
     * the input's *text* edge (1px border + 8px padding), because the eye aligns the words,
     * not the boxes. The count column is right-aligned with tabular figures so it does not
     * shift as the numbers change.
     */
    function TagSuggest({ idPrefix, rows, active, maxRows, onPick, onHover }) {
      if (rows.length === 0) return null;
      return h(
        'div',
        {
          className: 'dsh-pins-suggest',
          role: 'listbox',
          'aria-label': '已有标签',
          style: { maxHeight: `${maxRows * SUGGEST_ROW_HEIGHT}px` },
        },
        rows.map((row, index) =>
          h(
            'div',
            {
              key: row.tag,
              id: `${idPrefix}-${index}`,
              className: 'row',
              role: 'option',
              'aria-selected': index === active ? 'true' : 'false',
              'data-taken': row.taken ? '' : undefined,
              title: row.taken ? `这个片段已经有 #${row.tag}` : `#${row.tag}`,
              // mousedown, not click: the input would blur first and the list would close
              // before the pick lands.
              onMouseDown: (event) => {
                event.preventDefault();
                // Taken rows are offered too: the caller's answer ("you already have it")
                // is more useful than a click that silently does nothing.
                onPick(row.tag);
              },
              onMouseEnter: () => onHover(index),
            },
            h('span', { className: 'hash' }, '#'),
            h('span', { className: 'name' }, row.tag),
            h('span', { className: 'count' }, row.taken ? '已有' : String(row.count)),
          ),
        ),
      );
    }

    /**
     * Key handling shared by both tag inputs.
     *
     * Arrow keys belong to the suggestion list while it has rows: they are swallowed here
     * (`preventDefault` + `stopPropagation`) so the outer list — the cards, the
     * conversation — never moves under them. Enter applies the highlighted row **only when
     * the user moved with the arrows**; otherwise it commits what was typed, so typing
     * `gu` and pressing Enter creates `#gu` instead of silently becoming `#固定`.
     */
    function tagKeyDown(event, state) {
      // An IME commit is Enter too; submitting there would cut the composition short.
      if (event.nativeEvent?.isComposing === true) return;
      // A space is part of a tag name. The card root treats Space as "activate the card",
      // so the keystroke is stopped here — without preventing the default, which is what
      // inserts the character.
      if (event.key === ' ') {
        event.stopPropagation();
        return;
      }
      const rows = state.rows ?? [];
      const open = rows.length > 0 && state.listClosed !== true;
      if ((event.key === 'ArrowDown' || event.key === 'ArrowUp') && open) {
        event.preventDefault();
        event.stopPropagation();
        const step = event.key === 'ArrowDown' ? 1 : -1;
        const next =
          state.active < 0
            ? step > 0
              ? 0
              : rows.length - 1
            : (state.active + step + rows.length) % rows.length;
        state.onActive(next);
        state.onMoved(true);
        return;
      }
      if (event.key === 'Enter') {
        event.preventDefault();
        // The card root also listens for Enter (it activates or jumps the card). The tag
        // box owns Enter while it is focused, so the event must not reach that handler.
        event.stopPropagation();
        const row = state.moved === true && state.active >= 0 ? rows[state.active] : null;
        state.onSubmit(row && !row.taken ? row.tag : undefined);
        return;
      }
      if (event.key === 'Escape') {
        event.preventDefault();
        // Escape is a two-step gesture here: close the list, then the box. Without this the
        // bar's capture-phase document listener (and the card root) would also act, so both
        // steps happened at once and the box vanished on the first press.
        event.stopPropagation();
        if (open) {
          state.onCloseList(true);
          return;
        }
        state.onEscape();
      }
    }

    /**
     * The "new tag" row: a name saved before any passage uses it.
     *
     * Owns its own draft and keyboard state, so the panel does not carry six more pieces of
     * state for a control that is open briefly. Enter creates and keeps the row open — the
     * common case is seeding several names before filing anything — while Escape or a click
     * elsewhere closes it.
     */
    function TagCreator({ vocabulary, onCreated, onClose }) {
      const [draft, setDraft] = React.useState('');
      const [active, setActive] = React.useState(-1);
      const [moved, setMoved] = React.useState(false);
      const [closed, setClosed] = React.useState(false);
      const [composing, setComposing] = React.useState(false);
      const [frozen, setFrozen] = React.useState([]);

      const existing = new Set(vocabulary.map((row) => row.tag));
      const filtered = suggestTags(vocabulary, draft, existing);
      const rows = closed ? [] : composing ? frozen : filtered;

      /**
       * Create the typed name (or a picked one) and keep the row open.
       *
       * Picking a suggested row lands here too: every suggestion is an existing tag, so the
       * answer is "you already have it" rather than a click that does nothing.
       */
      const create = (picked) => {
        const raw = picked === undefined ? draft : picked;
        const name = normalizeTag(raw);
        if (name === '') {
          announce('标签名不能只有 # 或空格', 'info');
          return;
        }
        // Case-insensitive on purpose: two names differing only in case are separate
        // records by design, but a second one is almost always a typo, so it is refused.
        const clash = vocabulary.find((row) => row.tag.toLowerCase() === name.toLowerCase());
        if (clash) {
          announce(`已有 #${clash.tag}，换个名字吧`, 'info');
          return;
        }
        const result = onCreated(name);
        if (!result || result.ok !== true) {
          announce(result?.reason === 'full' ? '标签太多了，先删掉一些再建' : '这个标签名没法用', 'info');
          return;
        }
        setDraft('');
        setActive(-1);
        setMoved(false);
        setClosed(false);
        const cut = String(raw).trim().length > 24 ? '（超过 24 字的部分已省略）' : '';
        announce(`已创建 #${result.tag}${cut}`, result.persisted === false ? 'error' : 'info');
      };

      return h(
        'div',
        { className: 'dsh-pins-newtag' },
        h('input', {
          autoFocus: true,
          value: draft,
          placeholder: '新标签名，回车创建（可连续）',
          role: 'combobox',
          'aria-autocomplete': 'list',
          'aria-label': '新建标签',
          'aria-expanded': rows.length > 0 ? 'true' : 'false',
          'aria-controls': 'dsh-pins-newtag-suggest',
          'aria-activedescendant':
            active >= 0 && rows[active] ? `dsh-pins-newtag-suggest-${active}` : undefined,
          onChange: (event) => {
            setDraft(event.target.value);
            setActive(-1);
            setMoved(false);
            setClosed(false);
            if (event.nativeEvent?.isComposing !== true) setComposing(false);
          },
          onCompositionStart: () => {
            setComposing(true);
            setFrozen(rows);
          },
          onCompositionEnd: () => setComposing(false),
          onBlur: (event) => {
            // Clicking a suggestion or the toggle prevents the default of mousedown, so those
            // never reach here; a real click elsewhere closes the row.
            if (event.relatedTarget && event.currentTarget.closest('.dsh-pins-newtag')?.contains(event.relatedTarget)) {
              return;
            }
            onClose();
          },
          onKeyDown: (event) =>
            tagKeyDown(event, {
              rows,
              active,
              moved,
              listClosed: closed,
              onActive: setActive,
              onMoved: setMoved,
              onCloseList: setClosed,
              onSubmit: create,
              onEscape: onClose,
            }),
        }),
        h(TagSuggest, {
          idPrefix: 'dsh-pins-newtag-suggest',
          rows,
          active,
          maxRows: SUGGEST_ROWS_PANEL,
          onPick: create,
          onHover: setActive,
        }),
      );
    }

    /**
     * A collapsible tag manager.
     *
     * Tags are listed one per row with their full name, how many pins carry them,
     * and a trash button — the "long names get ellipsised" treatment used for
     * filtering chips is wrong here, because a delete control whose label you cannot
     * read is a control you cannot use.
     *
     * One component serves both scopes: a pin card passes that pin's tags, the panel
     * header passes every tag of the Session (or of every Session, in the overview).
     */
    function TagManager({ title, tags, countOf, onDelete, onToggleFilter, activeTags, startOpen, hint, testId, bodyClass, style }) {
      const [open, setOpen] = React.useState(startOpen === true);
      return h(
        'div',
        { className: 'tagmgr', 'data-cmp': testId ?? 'tagmgr', style },
        h(
          'button',
          {
            type: 'button',
            className: 'tagmgr-head',
            'aria-expanded': open ? 'true' : 'false',
            onClick: () => setOpen((value) => !value),
          },
          h('span', { className: 'chev' }, open ? '▾' : '▸'),
          h('span', null, title),
          h('span', { className: 'badge' }, tags.length),
        ),
        open
          ? h(
              'div',
              { className: `tagmgr-body${bodyClass ? ` ${bodyClass}` : ''}` },
              tags.length === 0
                ? h('div', { className: 'tagmgr-empty' }, '这个范围里还没有标签')
                : tags.map((tag) => {
                    const count = typeof countOf === 'function' ? countOf(tag) : 0;
                    const active = activeTags ? activeTags[tag] === true : false;
                    return h(
                      'div',
                      { key: tag, className: 'tagmgr-row', 'data-active': active ? '' : undefined },
                      // The name doubles as the filter in the panel header scope; in a
                      // card scope it is plain text, so nothing invites a click that
                      // would do nothing.
                      onToggleFilter
                        ? h(
                            'button',
                            {
                              type: 'button',
                              className: 'tagmgr-name filter',
                              title: active ? '取消这个筛选' : '只看带这个标签的片段',
                              onClick: () => onToggleFilter(tag, count),
                            },
                            `#${tag}`,
                          )
                        : h('span', { className: 'tagmgr-name' }, `#${tag}`),
                      // Always rendered: a standalone tag's 「×0」 is how the user sees that the name
            // was saved and simply has no passage yet.
            h(
              'span',
              { className: 'tagmgr-count', 'data-zero': count === 0 ? '' : undefined },
              `×${count}`,
            ),                      h(
                        'button',
                        {
                          type: 'button',
                          className: 'tagmgr-del',
                          title: `删除标签 #${tag}`,
                          'aria-label': `删除标签 ${tag}`,
                          onClick: (event) => {
                            event.preventDefault();
                            onDelete(tag);
                          },
                        },
                        '🗑',
                      ),
                    );
                  }),
              h('div', { className: 'tagmgr-hint' }, hint ?? TAG_MANAGER_HINT),
            )
          : null,
      );
    }

    /**
     * The panel-level tag manager: the same list, with a height the user controls.
     *
     * An unbounded tag list is a trap — with enough labels it consumed the whole
     * panel, so the pins below could not be reached and the only way to remove a
     * label was to delete the ones above it. The body therefore scrolls on its own
     * and its height is bounded from the start, and the drag handle lets the user
     * trade space between the manager and the pin list.
     */
    function PanelTagManager({ tags, countOf, onDelete, onToggleFilter, activeTags, title }) {
      const [height, setHeight] = React.useState(() => readPanelManagerHeight());

      React.useEffect(() => {
        writeJson(PANEL_HEIGHT_KEY, height);
      }, [height]);

      const startResize = (event) => {
        event.preventDefault();
        const body = event.currentTarget.parentElement?.querySelector('.tagmgr-body');
        if (!body) return;
        const from = event.clientY;
        const start = body.getBoundingClientRect().height;
        const move = (moveEvent) => setHeight(clampPanelManagerHeight(start + moveEvent.clientY - from));
        const stop = () => {
          document.removeEventListener('mousemove', move);
          document.removeEventListener('mouseup', stop);
        };
        document.addEventListener('mousemove', move);
        document.addEventListener('mouseup', stop);
      };

      return h(
        'div',
        { ...MGR_GUARD },
        h(TagManager, {
          title,
          tags,
          countOf,
          onDelete,
          onToggleFilter,
          activeTags,
          hint: '点右侧垃圾桶删除这个标签（只删标签，片段本身不会删）；点标签名可以筛选',
          bodyClass: 'tagmgr-scroll',
          style: { '--dsh-pins-mgr-height': `${Math.round(height)}px` },
          testId: 'panel-tag-manager',
        }),
        h('button', {
          type: 'button',
          className: 'tagmgr-resize',
          title: '上下拖动可以调整这块的高度',
          'aria-label': '调整标签管理区高度',
          onMouseDown: startResize,
          onClick: (event) => event.preventDefault(),
        }),
      );
    }

    //#endregion

    //#region export

    /** One line of attribution for a quote block: where the passage came from. */
    function pinOrigin(pin, title) {
      const bits = [];
      if (title) bits.push(title);
      if (pin.anchor?.turn) bits.push(`第 ${pin.anchor.turn} 轮`);
      bits.push(sourceLabel(pin));
      if (pin.anchor?.block === 'code') bits.push(`代码${pin.anchor.lang ? ` ${pin.anchor.lang}` : ''}`);
      return bits.join(' · ');
    }

    function quoteBlock(text) {
      return String(text ?? '')
        .replace(/\r\n?/g, '\n')
        .split('\n')
        .map((line) => `> ${line}`)
        .join('\n');
    }

    /**
     * Turn the panel's current view into a markdown outline and hand it to the browser.
     *
     * It exports exactly what is on screen — the same search and tag filters, the same
     * sort, the same two scopes — because an export that disagrees with the view it was
     * taken from is an export the user has to check by hand.
     *
     * Pins whose passage could not be re-located on screen are listed separately rather
     * than being dropped: a silent omission is how a "complete" outline becomes wrong.
     * Downloading needs no host, so this works in any browser; when the Blob URL route
     * is refused, the text is copied instead of being lost.
     *
     * @param input - the view to export: scope, filters, and how to read pins and titles.
     * @returns a message describing what happened, for the panel's notice.
     */
    async function exportOutline(input) {
      if (input?.mode === 'summaries') {
        // The summaries view has no export of its own; exporting the pin list under that label
        // would hand the user a different file than the view they are looking at.
        return { ok: false, message: '总结视图暂时不支持导出' };
      }
      try {
        const stamp = new Date();
        const pad = (value) => String(value).padStart(2, '0');
        const dateLine = `${stamp.getFullYear()}-${pad(stamp.getMonth() + 1)}-${pad(stamp.getDate())} ${pad(stamp.getHours())}:${pad(stamp.getMinutes())}`;
        const matches = (pin) =>
          matchesQuery(pin, input.query ?? '') &&
          (input.tagFilter === undefined || input.tagFilter.size === 0
            ? true
            : [...input.tagFilter].some((tag) => (pin.tags ?? []).includes(tag)));

        const groups = [];
        if (input.mode === 'all') {
          for (const [id, entry] of input.sessions) {
            const pins = input.list(id).filter(matches);
            if (pins.length > 0) groups.push({ id, entry, pins, title: input.titleOf(id) });
          }
        } else if (input.sessionId) {
          const pins = input.list(input.sessionId).filter(matches);
          if (pins.length > 0) {
            const entry = input.sessions.find(([id]) => id === input.sessionId)?.[1] ?? {};
            groups.push({ id: input.sessionId, entry, pins, title: input.titleOf(input.sessionId) });
          }
        }

        const lines = [];
        lines.push('# 固定片段提纲');
        lines.push('');
        lines.push(`导出时间：${dateLine}`);
        const scope = input.mode === 'all' ? `全部对话（${groups.length} 个）` : '本对话';
        const filters = [];
        if (input.query) filters.push(`搜索「${input.query}」`);
        if (input.tagFilter?.size > 0) filters.push(`标签 ${[...input.tagFilter].map((tag) => `#${tag}`).join(' ')}`);
        lines.push(`范围：${scope}${filters.length > 0 ? ` · 筛选：${filters.join(' · ')}` : ''}`);
        lines.push(`排序：${SORT_LABELS[input.sort] ?? SORT_LABELS['context-asc']}`);
        lines.push('');

        let exported = 0;
        let unlocated = 0;
        for (const group of groups) {
          const title = group.title || group.entry?.title || sessionLabel(group.entry ?? {});
          lines.push(`## ${title}`);
          lines.push('');
          for (const pin of group.pins) {
            lines.push(`### ${pinOrigin(pin, '') || '片段'}`);
            lines.push('');
            lines.push(quoteBlock(pin.text ?? pinQuote(pin)));
            lines.push('');
            const meta = [];
            if (Array.isArray(pin.tags) && pin.tags.length > 0) meta.push(`标签：${pin.tags.map((tag) => `#${tag}`).join(' ')}`);
            meta.push(`固定于 ${relTime(pin.pinnedAt) || '未知时间'}`);
            if (pin.anchor?.partial === true) meta.push('选区是不完整的片段');
            if (markerReport.get(pin.id) === 'miss') {
              meta.push('**原文未定位**');
              unlocated += 1;
            }
            lines.push(`_${meta.join(' · ')}_`);
            lines.push('');
            exported += 1;
          }
        }

        if (exported === 0) return { ok: false, message: '当前视图里没有可导出的片段' };

        lines.push('---');
        lines.push('');
        lines.push(`共 ${exported} 条固定片段。`);
        if (unlocated > 0) {
          lines.push('');
          lines.push(
            `其中 ${unlocated} 条在导出时未能定位到原文（卡片上标了「原文未找到」）；它们的内容仍然完整，只是跳转可能落回整条消息。`,
          );
        }
        const markdown = lines.join('\n');

        const name = `固定片段提纲-${stamp.getFullYear()}${pad(stamp.getMonth() + 1)}${pad(stamp.getDate())}-${pad(stamp.getHours())}${pad(stamp.getMinutes())}.md`;
        try {
          const blob = new Blob([markdown], { type: 'text/markdown;charset=utf-8' });
          const url = URL.createObjectURL(blob);
          const anchor = document.createElement('a');
          anchor.href = url;
          anchor.download = name;
          document.body.appendChild(anchor);
          anchor.click();
          anchor.remove();
          window.setTimeout(() => URL.revokeObjectURL(url), 10_000);
          return { ok: true, message: `已导出 ${exported} 条到 ${name}` };
        } catch (error) {
          console.error('[dsh-pins] 下载失败，改复制到剪贴板', error);
          try {
            if (!navigator.clipboard?.writeText) throw new Error('clipboard unavailable');
            await navigator.clipboard.writeText(markdown);
            return { ok: true, message: `下载被拒绝，已把 ${exported} 条提纲复制到剪贴板` };
          } catch {
            return { ok: false, message: '导出失败：浏览器既不允许下载也不允许写剪贴板' };
          }
        }
      } catch (error) {
        console.error('[dsh-pins] 导出失败', error);
        return { ok: false, message: `导出失败：${String(error?.message ?? error)}` };
      }
    }

    //#endregion

    //#region backup file (JSON export / import)

    /**
     * Client-side label written into backup files.
     *
     * `test/version-sync.js` asserts it equals `package.json`, because this constant cannot be
     * read from the package at runtime (the browser half has no `require` for it).
     */
    const PLUGIN_VERSION = '1.4.2';
    /** Schema identity: a file without it is not ours, whatever else it contains. */
    const BACKUP_FORMAT = 'dsh-pins-backup';
    /** Bumped only when the meaning of an existing field changes. */
    const BACKUP_VERSION = 1;
    /** Refused before parsing: 20 MB is already far outside this plugin's scale. */
    const BACKUP_MAX_BYTES = 20 * 1024 * 1024;
    const BACKUP_MAX_PINS = 20000;
    const BACKUP_MAX_SESSIONS = 5000;
    /** Per-passage ceiling. Slightly above the capture limit so legacy 2000-char records fit. */
    const BACKUP_MAX_TEXT = 2048;
    const BACKUP_MAX_TAGS_PER_PIN = 50;
    const BACKUP_MAX_EXTRA_TAGS = 200;
    const BACKUP_MAX_TITLE = 200;

    /**
     * Anchor fields a backup may carry.
     *
     * A whitelist, not a spread: a file is untrusted input, and `{ ...anchor }` would copy
     * `__proto__` and any field a future version happens to invent.
     */
    const ANCHOR_FIELDS = [
      'sessionId',
      'flowKey',
      'node',
      'kind',
      'turn',
      'offset',
      'rawOffset',
      'rawLength',
      'quote',
      'rawQuote',
      'msgOrder',
      'msgKey',
      'block',
      'lang',
      'partial',
      'truncated',
    ];
    /** Fields compared when the same id arrives with a different body. Tags union separately. */
    const CONTENT_FIELDS = ['rawQuote', 'quote', 'rawOffset', 'rawLength', 'turn', 'msgKey'];

    const BACKUP_ANCHOR_NUMBERS = new Set(['turn', 'offset', 'rawOffset', 'rawLength', 'msgOrder']);
    const BACKUP_ANCHOR_FLAGS = new Set(['partial', 'truncated']);

    /**
     * A plain object: not an array, not a class instance.
     *
     * `typeof [] === 'object'`, so without this check an array accepted as `msgOrder` would be
     * read as `{0: first, 1: second}` and pretend to be real data.
     */
    function backupObject(value) {
      return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
    }

    function backupNumber(value, fallback) {
      // Only real numbers. `Number(true)` is 1 and `Number('12')` is 12, which turned hand-edited
      // booleans and strings into plausible values — a `version: true` file parsed as version 1.
      return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
    }

    /** A string field, capped. Numbers and objects read as "absent", never as text. */
    function backupString(value, limit) {
      if (typeof value !== 'string') return '';
      return limit > 0 && value.length > limit ? value.slice(0, limit) : value;
    }

    /** Normalized, deduped, capped tag list. */
    function backupTags(value) {
      const out = [];
      const seen = new Set();
      for (const raw of Array.isArray(value) ? value : []) {
        if (typeof raw !== 'string') continue;
        const tag = normalizeTag(raw);
        if (tag === '' || seen.has(tag)) continue;
        seen.add(tag);
        out.push(tag);
        if (out.length >= BACKUP_MAX_TAGS_PER_PIN) break;
      }
      return out;
    }

    /**
     * Copy the whitelisted anchor fields.
     *
     * @returns the anchor, or `null` when the passage could not be located from it
     *   (no row key, or no quote to search for). A record like that is reported, not imported:
     *   a pin whose passage can never be found is a worse outcome than a skipped line.
     */
    function backupAnchor(value) {
      if (!backupObject(value)) return null;
      const anchor = {};
      for (const field of ANCHOR_FIELDS) {
        const raw = value[field];
        if (raw === undefined || raw === null) continue;
        if (BACKUP_ANCHOR_NUMBERS.has(field)) {
          const number = backupNumber(raw, null);
          // These are counts: a negative or fractional value can only come from a hand-edited
          // file, and keeping it would poison every interval computed from it.
          if (number !== null && Number.isInteger(number) && number >= 0) anchor[field] = number;
          continue;
        }
        if (BACKUP_ANCHOR_FLAGS.has(field)) {
          // Both values are facts. Dropping `false` made a restored 「未截断」 record fall back to
          // the legacy length heuristic, which mislabels a passage that is exactly 600 characters.
          if (raw === true || raw === false) anchor[field] = raw;
          continue;
        }
        const text = backupString(raw, field === 'quote' || field === 'rawQuote' ? 0 : 400);
        if (text !== '') anchor[field] = text;
      }
      if (typeof anchor.flowKey !== 'string' || anchor.flowKey === '') return null;
      // The file always carries `quote`: an older version reads it, and a person reading the
      // backup should not have to collapse whitespace in their head.
      if (typeof anchor.quote !== 'string' || anchor.quote === '') anchor.quote = anchorQuote(anchor);
      if (typeof anchor.quote !== 'string' || anchor.quote === '') return null;
      return anchor;
    }

    /**
     * One pin, copied field by field.
     *
     * @returns `{ ok: true, pin, truncated }` or `{ ok: false, reason }`.
     */
    function backupPin(value) {
      if (!value || typeof value !== 'object') return { ok: false, reason: 'not-object' };
      const id = backupString(value.id, 0);
      if (id === '') return { ok: false, reason: 'no-id' };
      const anchor = backupAnchor(value.anchor);
      if (anchor === null) return { ok: false, reason: 'no-anchor' };
      const rawText = backupString(value.text, 0);
      const text = rawText === '' ? anchorQuote(anchor) : rawText;
      const cut = text.length > BACKUP_MAX_TEXT;
      const pin = {
        id,
        text: cut ? text.slice(0, BACKUP_MAX_TEXT) : text,
        tags: backupTags(value.tags),
        pinnedAt: backupNumber(value.pinnedAt, 0),
        anchor,
      };
      let rawCut = false;
      if (typeof anchor.rawQuote === 'string' && anchor.rawQuote.length > BACKUP_MAX_TEXT) {
        // The card, the painted range and "copy" all describe the same passage; shortening only
        // `text` left the anchor's raw quote longer, so the three disagreed after an import.
        const rawQuote = anchor.rawQuote.slice(0, BACKUP_MAX_TEXT);
        pin.anchor = { ...anchor, rawQuote, rawLength: rawQuote.length };
        // A stored `quote` described the longer passage; re-derive it from what is actually kept
        // so the locator searches for text this record still holds.
        if (typeof pin.anchor.quote === 'string') pin.anchor.quote = rawQuote.replace(/\s+/g, ' ');
        rawCut = true;
      }
      if (cut || rawCut) pin.anchor = { ...pin.anchor, truncated: true };
      return { ok: true, truncated: cut || rawCut, pin };
    }

    /** One session entry, copied the same way. */
    function backupSession(value, truncated) {
      const entry = backupObject(value) ? value : {};
      const pins = [];
      for (const record of Array.isArray(entry.pins) ? entry.pins : []) {
        const one = backupPin(record);
        if (!one.ok) {
          truncated.invalid += 1;
          continue;
        }
        if (one.truncated) truncated.text += 1;
        pins.push(one.pin);
      }
      if (pins.length === 0) return null;
      const session = {
        pins,
        firstAt: backupNumber(entry.firstAt, 0),
        updatedAt: backupNumber(entry.updatedAt, 0),
      };
      const title = backupString(entry.title, BACKUP_MAX_TITLE);
      if (title !== '') session.title = title;
      return session;
    }

    /**
     * Build a backup file from the live state.
     *
     * The file carries every field a restore needs, including ones that can be derived
     * (`text`, `quote`, `rawQuote`): a backup travels between versions, and recomputing a field
     * that its version no longer writes would silently lose the passage.
     *
     * @param scopeId - restrict to one session; `null`/`undefined` exports everything.
     */
    function buildBackup(scopeId) {
      // `undefined` means "everything"; `null` means "the caller could not resolve a Session",
      // and exporting everything in that case would answer the wrong question silently.
      if (scopeId === null) return null;
      // A scoped export answers "give me this conversation", so it must not carry the machine's
      // global assets (models, tag vocabulary, message order, preferences) or another
      // conversation's summaries: that is how a "this conversation" file leaked the rest.
      const scoped = scopeId !== undefined;
      const raw = readJson(STATE_KEY, null);
      const data = raw && typeof raw === 'object' ? raw : {};
      const source = backupObject(data.sessions) ? data.sessions : {};
      const truncated = { text: 0, invalid: 0 };
      // No prototype: a session named `__proto__` must become an ordinary own key here, and a
      // session named `constructor` must not be able to answer for itself from the prototype chain.
      const sessions = Object.create(null);
      for (const [id, entry] of Object.entries(source)) {
        if (scopeId !== undefined && scopeId !== null && String(id) !== String(scopeId)) continue;
        if (Object.keys(sessions).length >= BACKUP_MAX_SESSIONS) break;
        const session = backupSession(entry, truncated);
        if (session) sessions[id] = session;
      }
      const order = Array.isArray(data.order) ? data.order.filter((id) => typeof id === 'string') : [];
      const extraTags = store.extraTags().flatMap((tag) => {
        const name = normalizeTag(tag);
        return name === '' ? [] : [name];
      });
      // Keep the summaries this conversation took part in, with only this conversation's sources:
      // a summary that quotes two sessions is useful on both sides, but the other side's text
      // must not travel with this file.
      const summaries = scoped
        ? summaryStore
            .items()
            .map((item) => ({
              ...item,
              sources: (Array.isArray(item.sources) ? item.sources : []).filter(
                (source) => String(source?.sessionId ?? '') === String(scopeId),
              ),
            }))
            .filter((item) => item.sources.length > 0)
        : summaryStore.items();
      const file = {
        format: BACKUP_FORMAT,
        version: BACKUP_VERSION,
        host: `${PKG}@${PLUGIN_VERSION}`,
        exportedAt: new Date().toISOString(),
        data: {
          sessions,
          // `order` and `sort` are state, not preference: without them a restored 「全部」 view
          // would re-sort itself and an exported outline would look different after a restore.
          order: order.filter((id) => Object.hasOwn(sessions, id)),
          sort: normalizeSort(data.sort),
          extraTags: extraTags.slice(0, BACKUP_MAX_EXTRA_TAGS),
          summaries,
          models: exportableModels(),
          msgOrder: (() => {
            const saved = readJson(STABLE_ORDER_KEY, null);
            const plain = {};
            if (saved && typeof saved === 'object') {
              for (const [key, value] of Object.entries(saved)) {
                const number = backupNumber(value, null);
                if (number !== null) plain[key] = number;
              }
            }
            return plain;
          })(),
        },
        preferences: {
          mode: store.getMode(),
          barMode,
          hover: pinHoverOn,
          shortcut: shortcutOn,
          tagmgrHeight: readPanelManagerHeight(),
          // An empty prompt means "the shipped default": restoring it clears a local edit instead
          // of pinning today's default text into the file forever.
          summaryPrompt: readPromptTemplate() === DEFAULT_SUMMARY_PROMPT ? '' : readPromptTemplate(),
          summaryQuoteLimit: readSummaryQuoteLimit(),
        },
      };
      if (scoped) {
        delete file.data.extraTags;
        delete file.data.models;
        delete file.data.msgOrder;
        delete file.preferences;
      }
      return file;
    }

    /**
     * Validate and normalize a backup file. Pure: text in, structure out, no storage.
     *
     * Refusal is all-or-nothing. A file that half-parses must not be half-imported, so every
     * fatal condition returns `ok: false` with a reason the UI can show verbatim; per-record
     * problems only count, they do not abort the file.
     */
    function parseBackup(text) {
      if (typeof text !== 'string' || text.trim() === '') return { ok: false, reason: 'empty', message: '文件是空的' };
      if (text.length > BACKUP_MAX_BYTES) {
        return { ok: false, reason: 'too-big', message: `文件超过 ${Math.round(BACKUP_MAX_BYTES / 1024 / 1024)} MB，拒绝导入` };
      }
      let raw = null;
      try {
        raw = JSON.parse(text);
      } catch {
        return { ok: false, reason: 'json', message: '这不是有效的 JSON（文件可能被截断或不是备份）' };
      }
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { ok: false, reason: 'shape', message: '文件内容不是一个对象' };
      if (raw.format !== BACKUP_FORMAT) return { ok: false, reason: 'format', message: '这不是固定片段的备份文件（format 不符）' };
      const version = backupNumber(raw.version, 0);
      if (!Number.isInteger(version) || version < 1 || version > BACKUP_VERSION) {
        return { ok: false, reason: 'version', message: `备份版本 ${String(raw.version)} 不受支持：本版本只能读到 ${BACKUP_VERSION}` };
      }

      const data = backupObject(raw.data) ? raw.data : {};
      const truncated = { text: 0, invalid: 0 };
      const sessions = Object.create(null);
      let pins = 0;
      const source = backupObject(data.sessions) ? data.sessions : {};
      for (const [sessionId, entry] of Object.entries(source)) {
        if (pins >= BACKUP_MAX_PINS) break;
        if (Object.keys(sessions).length >= BACKUP_MAX_SESSIONS) break;
        // `__proto__` on a normal object is an accessor, not a key: assigning a session to it
        // silently changes the prototype and the session disappears, while its pins are still
        // counted — the report then says "added 1" for a passage that was never stored.
        // `constructor`/`prototype` are worse: every object already answers them. Such sessions
        // are refused and counted, never stored.
        const name = String(sessionId);
        if (name === '__proto__' || name === 'constructor' || name === 'prototype') {
          truncated.invalid += 1;
          continue;
        }
        const session = backupSession(entry, truncated);
        if (!session) continue;
        // Trim the session to what is left of the global ceiling rather than dropping it whole.
        const room = BACKUP_MAX_PINS - pins;
        if (session.pins.length > room) session.pins = session.pins.slice(0, room);
        pins += session.pins.length;
        sessions[String(sessionId)] = session;
      }

      const extraTags = [];
      const seenTags = new Set();
      for (const value of Array.isArray(data.extraTags) ? data.extraTags : []) {
        const tag = typeof value === 'string' ? normalizeTag(value) : '';
        if (tag === '' || seenTags.has(tag)) continue;
        seenTags.add(tag);
        extraTags.push(tag);
        if (extraTags.length >= BACKUP_MAX_EXTRA_TAGS) break;
      }

      const msgOrder = {};
      const sourceOrder = backupObject(data.msgOrder) ? data.msgOrder : {};
      for (const [key, value] of Object.entries(sourceOrder)) {
        const number = backupNumber(value, null);
        if (number !== null && Number.isInteger(number) && number >= 0) {
          msgOrder[key] = number;
        } else {
          // A negative or fractional high-water mark would move message order backwards.
          truncated.invalid += 1;
        }
      }

      const summaries = [];
      for (const value of Array.isArray(data.summaries) ? data.summaries : []) {
        const summary = normalizeSummary(value);
        if (summary) summaries.push(summary);
        if (summaries.length >= MAX_SUMMARIES) break;
      }

      const models = { version: 1, selectedId: '', items: [] };
      if (backupObject(data.models) && Array.isArray(data.models.items)) {
        for (const value of data.models.items) {
          // A non-object entry, or one with neither an endpoint nor a model name, is not a
          // profile: normalizing `{}` would invent「未命名模型」and put it in the dropdown.
          if (!backupObject(value)) continue;
          const model = normalizeModelProfile({ ...value, remember: false });
          if (!model) continue;
          if (model.endpoint === '' && model.model === '') continue;
          if (models.items.length >= 50) break;
          models.items.push(model);
        }
        models.selectedId = models.items.some((model) => model.id === data.models.selectedId)
          ? data.models.selectedId
          : (models.items[0]?.id ?? '');
      }

      const preferences = backupObject(raw.preferences) ? raw.preferences : null;
      return {
        ok: true,
        backup: {
          format: BACKUP_FORMAT,
          version,
          host: backupString(raw.host, 120),
          exportedAt: backupString(raw.exportedAt, 64),
          data: {
            sessions,
            order: (Array.isArray(data.order) ? data.order : []).filter((id) => typeof id === 'string' && Object.hasOwn(sessions, id)),
            sort: normalizeSort(data.sort),
            extraTags,
            msgOrder,
            summaries,
            models,
          },
          preferences: preferences
            ? {
                mode: preferences.mode === 'all' ? 'all' : 'session',
                barMode: BAR_MODES.includes(preferences.barMode) ? preferences.barMode : null,
                hover: typeof preferences.hover === 'boolean' ? preferences.hover : null,
                shortcut: typeof preferences.shortcut === 'boolean' ? preferences.shortcut : null,
                tagmgrHeight: backupNumber(preferences.tagmgrHeight, null),
                // Absent when the file predates these fields: omitting them (rather than writing
                // null) keeps an old file's parse output exactly the shape older versions expect.
                // For the prompt, '' means "the shipped default".
                ...(typeof preferences.summaryPrompt === 'string'
                  ? { summaryPrompt: backupString(preferences.summaryPrompt, 20000) }
                  : {}),
                ...(backupNumber(preferences.summaryQuoteLimit, null) !== null
                  ? { summaryQuoteLimit: backupNumber(preferences.summaryQuoteLimit, null) }
                  : {}),
              }
            : null,
        },
        stats: {
          sessions: Object.keys(sessions).length,
          pins,
          truncatedText: truncated.text,
          invalidRecords: truncated.invalid,
        },
      };
    }

    /** What counts as "the same body" when two records share an id. */
    function contentSignatureOf(pin) {
      const anchor = pin?.anchor ?? {};
      return CONTENT_FIELDS.map((field) => {
        // `quote` may be stored or derived; compare the derived form so a legacy record and its
        // compacted twin are the same passage, not a conflict.
        const value = field === 'quote' ? anchorQuote(anchor) : anchor[field];
        return value === undefined || value === null ? '' : String(value);
      }).join('\u0000');
    }

    /** Identity of the passage's position inside one Session. */
    function slotKeyOf(sessionId, pin) {
      const anchor = pin?.anchor ?? {};
      const offset = backupNumber(anchor.rawOffset, -1);
      const length = backupNumber(anchor.rawLength, -1);
      if (typeof anchor.flowKey !== 'string' || anchor.flowKey === '') return '';
      if (offset < 0 || length < 0) return '';
      return `${sessionId}\u0000${anchor.flowKey}\u0000${offset}\u0000${length}`;
    }

    /** Fallback identity for files written before offsets were recorded: same row, same words. */
    function textKeyOf(sessionId, pin) {
      const anchor = pin?.anchor ?? {};
      const text = typeof anchor.rawQuote === 'string' && anchor.rawQuote !== '' ? anchor.rawQuote : anchorQuote(anchor);
      if (typeof anchor.flowKey !== 'string' || anchor.flowKey === '') return '';
      if (typeof text !== 'string' || text === '') return '';
      return `${sessionId}\u0000${anchor.flowKey}\u0000${text}`;
    }

    /** Field-by-field difference, for the conflict panel. */
    function diffPins(local, incoming) {
      const rows = [];
      for (const field of CONTENT_FIELDS) {
        const left = field === 'quote' ? anchorQuote(local?.anchor) : local?.anchor?.[field];
        const right = field === 'quote' ? anchorQuote(incoming?.anchor) : incoming?.anchor?.[field];
        if (String(left ?? '') !== String(right ?? '')) rows.push({ field, local: left ?? '', incoming: right ?? '' });
      }
      const leftTags = (local?.tags ?? []).join('\u0000');
      const rightTags = (incoming?.tags ?? []).join('\u0000');
      if (leftTags !== rightTags) rows.push({ field: 'tags', local: local?.tags ?? [], incoming: incoming?.tags ?? [] });
      return rows;
    }

    /** Queue a tag union for one existing pin, unless the file adds nothing. */
    function queueTagUnion(plan, sessionId, existing, incoming) {
      const union = [];
      const seen = new Set();
      for (const tag of [...(existing.tags ?? []), ...(incoming.tags ?? [])]) {
        const name = normalizeTag(tag);
        if (name === '' || seen.has(name)) continue;
        seen.add(name);
        union.push(name);
      }
      if (union.length <= (existing.tags ?? []).length) return;
      const key = `${sessionId}\u0000${existing.id}`;
      if (plan.mergeTags.has(key)) {
        plan.mergeTags.get(key).tags = union;
        return;
      }
      plan.mergeTags.set(key, { sessionId, id: existing.id, tags: union });
    }

    /**
     * Decide what an import would do, without touching storage.
     *
     * Duplicate detection runs in three passes — id, then position, then text — because a file
     * can be older than the stored record (same passage, new id) or newer (same id, body
     * changed). Tags only ever union: they are a set, not a body.
     *
     * @param local - `{ sessions }` as currently stored.
     * @returns `{ add, mergeTags, conflicts, duplicates }`; `conflicts` carries both records so
     *   the panel can show a diff before anything is written.
     */
    function planImport(backup, local) {
      const plan = { add: [], mergeTags: new Map(), conflicts: [], duplicates: 0 };
      // Records the file itself repeats, or that arrive without an id. They cannot be written, so
      // counting them apart keeps 「新增 N」 equal to what actually lands in storage.
      let invalid = 0;
      // Carried only when the file names a sort this version understands: an old backup that
      // predates the field must not reset the local view to the default.
      const sort = typeof backup?.data?.sort === 'string' && SORT_MODES.includes(backup.data.sort) ? backup.data.sort : '';
      const byId = new Map();
      const bySlot = new Map();
      const byText = new Map();
      for (const [sessionId, entry] of Object.entries(local?.sessions ?? {})) {
        for (const pin of Array.isArray(entry?.pins) ? entry.pins : []) {
          if (typeof pin?.id !== 'string' || pin.id === '') continue;
          byId.set(pin.id, { sessionId, pin });
          const slot = slotKeyOf(sessionId, pin);
          if (slot !== '' && !bySlot.has(slot)) bySlot.set(slot, { sessionId, pin });
          const text = textKeyOf(sessionId, pin);
          if (text !== '' && !byText.has(text)) byText.set(text, { sessionId, pin });
        }
      }
      // One id may appear only once per file: a hand-edited or concatenated file can repeat a
      // record, and adding both would leave two pins with the same id in the same session.
      const seenPinIds = new Set();
      for (const [sessionId, entry] of Object.entries(backup?.data?.sessions ?? {})) {
        for (const pin of Array.isArray(entry?.pins) ? entry.pins : []) {
          if (typeof pin?.id !== 'string' || pin.id === '') {
            invalid += 1;
            continue;
          }
          if (seenPinIds.has(pin.id)) {
            invalid += 1;
            continue;
          }
          seenPinIds.add(pin.id);
          const same = byId.get(pin.id);
          if (same) {
            if (contentSignatureOf(same.pin) === contentSignatureOf(pin)) {
              plan.duplicates += 1;
              queueTagUnion(plan, same.sessionId, same.pin, pin);
            } else {
              plan.conflicts.push({ sessionId: same.sessionId, local: same.pin, incoming: pin, diff: diffPins(same.pin, pin) });
            }
            continue;
          }
          const slot = slotKeyOf(sessionId, pin);
          const position = slot === '' ? undefined : bySlot.get(slot);
          if (position) {
            plan.duplicates += 1;
            queueTagUnion(plan, position.sessionId, position.pin, pin);
            continue;
          }
          const text = textKeyOf(sessionId, pin);
          const textual = text === '' ? undefined : byText.get(text);
          if (textual) {
            plan.duplicates += 1;
            queueTagUnion(plan, textual.sessionId, textual.pin, pin);
            continue;
          }
          plan.add.push({ sessionId, pin });
        }
      }
      // Summaries carry their own ids and never merge by position: same id + same body is a
      // duplicate, same id + different body keeps the local copy (no overwrite UI for v1).
      const localSummaries = Array.isArray(local?.summaries) ? local.summaries : [];
      const summaryById = new Map(localSummaries.map((item) => [item.id, item]));
      const summaryAdd = [];
      let summaryDuplicates = 0;
      let summaryConflicts = 0;
      const seenSummaryIds = new Set();
      for (const summary of Array.isArray(backup?.data?.summaries) ? backup.data.summaries : []) {
        if (!summary?.id || seenSummaryIds.has(summary.id)) {
          invalid += 1;
          continue;
        }
        seenSummaryIds.add(summary.id);
        const same = summaryById.get(summary.id);
        if (!same) {
          summaryAdd.push(summary);
          continue;
        }
        if (same.body === summary.body) summaryDuplicates += 1;
        else summaryConflicts += 1;
      }

      // Models merge by id and never overwrite: an import can add a provider, not silently
      // repoint one this machine already uses.
      const localModels = Array.isArray(local?.models) ? local.models : [];
      const modelById = new Map(localModels.map((model) => [model.id, model]));
      const modelAdd = [];
      let modelDuplicates = 0;
      // Every imported profile gets a fresh id, even when the file's id is unused here. Keys are
      // stored per id: keeping the file's id could silently attach a key this machine already
      // holds for a different model, and two profiles sharing an id make the selection ambiguous.
      const modelIdMap = new Map();
      const seenModelIds = new Set();
      for (const model of Array.isArray(backup?.data?.models?.items) ? backup.data.models.items : []) {
        if (!model?.id) {
          invalid += 1;
          continue;
        }
        if (seenModelIds.has(model.id)) {
          invalid += 1;
          continue;
        }
        seenModelIds.add(model.id);
        if (modelById.has(model.id)) {
          modelDuplicates += 1;
          continue;
        }
        const fresh = { ...model, id: newId() };
        modelIdMap.set(model.id, fresh.id);
        modelAdd.push(fresh);
      }
      const modelSelected = modelIdMap.get(backupString(backup?.data?.models?.selectedId, 80)) ?? '';

      const extraTags = [];
      for (const tag of backup?.data?.extraTags ?? []) {
        const name = normalizeTag(tag);
        if (name !== '' && !extraTags.includes(name)) extraTags.push(name);
      }
      const sessionMeta = {};
      for (const [sessionId, entry] of Object.entries(backup?.data?.sessions ?? {})) {
        sessionMeta[sessionId] = {
          firstAt: backupNumber(entry?.firstAt, 0),
          updatedAt: backupNumber(entry?.updatedAt, 0),
          title: backupString(entry?.title, BACKUP_MAX_TITLE),
        };
      }
      return {
        add: plan.add,
        mergeTags: [...plan.mergeTags.values()],
        conflicts: plan.conflicts,
        duplicates: plan.duplicates,
        // Carried so `applyImport` does not have to re-read the file for these three.
        extraTags,
        sessionOrder: Object.keys(backup?.data?.sessions ?? {}),
        sessionMeta,
        msgOrder: backup?.data?.msgOrder ?? {},
        summaryAdd,
        summaryDuplicates,
        summaryConflicts,
        modelAdd,
        modelDuplicates,
        modelSelected,
        invalid,
        sort,
        preferences: backup?.preferences ?? null,
      };
    }

    /**
     * Apply one import plan to storage, once, with rollback.
     *
     * Local storage gives us no transaction, so the affected keys are written by hand after
     * snapshotting their raw values; any failure restores that snapshot and leaves the store as
     * it was. The store then reloads from storage instead of being patched in memory — one
     * source of truth, and the same one a page refresh would see.
     *
     * @param plan - the result of `planImport`.
     * @param options.overwrite - Set of `${sessionId}\u0000${pinId}` chosen in the conflict panel.
     * @param options.preferences - apply the file's preferences too (default: keep local).
     */
    function applyImport(plan, options) {
      const overwrite = options?.overwrite instanceof Set ? options.overwrite : new Set();
      const importPreferences = options?.preferences === true;
      const keys = [STATE_KEY, EXTRA_TAGS_KEY, STABLE_ORDER_KEY, SUMMARIES_KEY, MODELS_KEY, MODE_KEY, BAR_MODE_KEY, PIN_HOVER_KEY, SHORTCUT_KEY, PANEL_HEIGHT_KEY];
      const snapshot = new Map();
      let storage = null;
      try {
        storage = globalThis.localStorage ?? null;
        if (!storage) throw new Error('localStorage unavailable');
        for (const key of keys) snapshot.set(key, storage.getItem(key));
      } catch (error) {
        return { ok: false, message: `这个页面不允许访问本地存储：${String(error?.message ?? error)}` };
      }

      /** Rebuild every in-memory layer from what storage currently holds. */
      const syncMemory = () => {
        store.reload();
        summaryStore.reload();
        stableMsgOrder.clear();
        loadStableMsgOrder();
        syncPreferencesFromStorage();
        markerState.located.clear();
        scheduleMarkers(false);
        notifyModelsChanged();
      };

      try {
        const current = normalizeData(readJson(STATE_KEY, null));
        const sessions = Object.assign(Object.create(null), current.sessions);
        const counts = { added: 0, overwritten: 0, tagsMerged: 0 };
        const entryFor = (sessionId) => {
          const key = String(sessionId);
          if (!Object.hasOwn(sessions, key)) sessions[key] = { pins: [], firstAt: Date.now(), updatedAt: Date.now() };
          if (!Array.isArray(sessions[key].pins)) sessions[key].pins = [];
          return sessions[key];
        };

        for (const row of plan.add ?? []) {
          entryFor(row.sessionId).pins = [...entryFor(row.sessionId).pins, compactPin(row.pin)];
          counts.added += 1;
        }
        for (const conflict of plan.conflicts ?? []) {
          if (!overwrite.has(`${conflict.sessionId}\u0000${conflict.local.id}`)) continue;
          const entry = sessions[String(conflict.sessionId)];
          if (!entry) continue;
          let replaced = false;
          entry.pins = entry.pins.map((pin) => {
            if (pin.id !== conflict.local.id) return pin;
            replaced = true;
            return compactPin(conflict.incoming);
          });
          // Only a pin that was found and rewritten counts: the report must not claim an overwrite
          // that never touched anything (the local record may have moved since the plan was made).
          if (replaced) counts.overwritten += 1;
        }
        for (const merge of plan.mergeTags ?? []) {
          const pin = sessions[String(merge.sessionId)]?.pins?.find((each) => each.id === merge.id);
          if (!pin) continue;
          if (merge.tags.length <= (pin.tags ?? []).length) continue;
          pin.tags = [...merge.tags];
          counts.tagsMerged += 1;
        }
        for (const [sessionId, meta] of Object.entries(plan.sessionMeta ?? {})) {
          const entry = sessions[String(sessionId)];
          if (!entry) continue;
          if (meta.firstAt > 0 && !entry.firstAt) entry.firstAt = meta.firstAt;
          if (meta.updatedAt > 0) entry.updatedAt = meta.updatedAt;
          if (meta.title && !entry.title) entry.title = meta.title;
        }

        const order = Array.isArray(current.order) ? [...current.order] : [];
        for (const sessionId of plan.sessionOrder ?? []) {
          if (sessions[sessionId] && !order.includes(sessionId)) order.push(sessionId);
        }

        const extras = new Set(normalizeExtraTags(readJson(EXTRA_TAGS_KEY, null)));
        for (const tag of plan.extraTags ?? []) extras.add(tag);
        const nextExtras = [...extras].slice(0, MAX_EXTRA_TAGS);

        // Message order is a monotonic correction map: never let an import move it backwards.
        const savedOrder = readJson(STABLE_ORDER_KEY, null);
        const nextOrder = backupObject(savedOrder) ? { ...savedOrder } : {};
        for (const [key, value] of Object.entries(plan.msgOrder ?? {})) {
          const number = backupNumber(value, null);
          if (number === null) continue;
          const known = backupNumber(nextOrder[key], null);
          if (known === null || number > known) nextOrder[key] = number;
        }

        const nextState = { ...current, sessions, order };
        if (plan.sort) nextState.sort = plan.sort;
        storage.setItem(STATE_KEY, JSON.stringify(nextState));
        storage.setItem(EXTRA_TAGS_KEY, JSON.stringify(nextExtras));
        storage.setItem(STABLE_ORDER_KEY, JSON.stringify(nextOrder));
        // Summaries are appended, never replaced: an import may add assets but must not drop
        // the ones this machine already holds.
        // This machine's summaries are never trimmed to make room: the import may only add, and
        // the storage cap is enforced by dropping the tail on read, so putting local records last
        // would have silently deleted the oldest ones. The cap falls on the imported extras.
        const incomingSummaries = Array.isArray(plan.summaryAdd) ? plan.summaryAdd : [];
        const localSummaries = summaryStore.items();
        const summaryRoom = Math.max(0, MAX_SUMMARIES - localSummaries.length);
        const acceptedSummaries = incomingSummaries.slice(0, summaryRoom);
        const summariesDropped = incomingSummaries.length - acceptedSummaries.length;
        const summaryItems = [...acceptedSummaries, ...localSummaries];
        if (summariesDropped > 0) {
          console.warn('[dsh-pins] 总结已达上限，导入时放不下', { dropped: summariesDropped, cap: MAX_SUMMARIES });
        }
        storage.setItem(SUMMARIES_KEY, JSON.stringify({ version: SUMMARIES_VERSION, items: summaryItems }));
        const modelState = readModelsState();
        // Keep this machine's selection. Only a machine with no models at all adopts the file's,
        // mapped to the fresh id assigned in planImport.
        const selectedModelId = modelState.selectedId || plan.modelSelected || '';
        storage.setItem(
          MODELS_KEY,
          JSON.stringify({ version: 1, selectedId: selectedModelId, items: [...(plan.modelAdd ?? []), ...modelState.items] }),
        );

        const prefs = importPreferences ? plan.preferences : null;
        if (prefs) {
          if (prefs.mode === 'all' || prefs.mode === 'session') storage.setItem(MODE_KEY, JSON.stringify(prefs.mode));
          if (prefs.barMode) storage.setItem(BAR_MODE_KEY, JSON.stringify(prefs.barMode));
          if (typeof prefs.hover === 'boolean') storage.setItem(PIN_HOVER_KEY, JSON.stringify(prefs.hover));
          if (typeof prefs.shortcut === 'boolean') storage.setItem(SHORTCUT_KEY, JSON.stringify(prefs.shortcut));
          if (Number.isFinite(prefs.tagmgrHeight)) storage.setItem(PANEL_HEIGHT_KEY, JSON.stringify(prefs.tagmgrHeight));
          if (typeof prefs.summaryPrompt === 'string') savePromptTemplate(prefs.summaryPrompt);
          if (Number.isFinite(prefs.summaryQuoteLimit)) saveSummaryQuoteLimit(prefs.summaryQuoteLimit);
        }

        // Memory is rebuilt last and from one place: these calls are the only step after the
        // writes that can throw, and the rollback path needs exactly the same work.
        syncMemory();
        return { ok: true, ...counts, summariesAdded: acceptedSummaries.length, summariesDropped };
      } catch (error) {
        console.error('[dsh-pins] 导入失败，开始回滚', error);
        let restored = true;
        for (const [key, raw] of snapshot) {
          try {
            if (raw === null) storage.removeItem(key);
            else storage.setItem(key, raw);
          } catch {
            restored = false;
          }
        }
        try {
          // The same rebuild the success path uses. Reloading only the pin store left the summary
          // store and the preference mirrors holding the values that were just rolled back.
          syncMemory();
        } catch (syncError) {
          restored = false;
          console.error('[dsh-pins] 回滚后重建内存失败', syncError);
        }
        const detail = String(error?.message ?? error);
        return {
          ok: false,
          restored,
          message: restored
            ? `导入失败，已回滚到导入前的数据：${detail}`
            : `导入失败，且回滚没有完全成功：${detail}。刷新页面后再试。`,
        };
      }
    }

    /**
     * The Session the sidebar is showing, or null when nothing is open.
     *
     * Same two fallbacks the floating bar uses: the mounted Session, then the list's current
     * one. A global panel can legitimately leave `mounted` empty while a conversation is open.
     */
    function currentSessionId(context) {
      try {
        const mounted = context?.get?.('sidebarRight')?.mounted?.getSnapshot?.() ?? null;
        if (mounted) return mounted;
      } catch {
        /* the sidebar service may be absent; the list below is the fallback */
      }
      try {
        const current = context?.get?.('sessions')?.list?.getSnapshot?.()?.current;
        if (current) return current;
      } catch {
        /* no list either */
      }
      return null;
    }

    /**
     * Whether this Session still exists on this machine. Three states on purpose.
     *
     * `unknown` is the third one and it matters: before the directory has loaded, "missing" is
     * not a fact. Marking a card that came from this very machine would be worse than marking
     * it late, so an unloaded directory reports `unknown` and nothing is marked.
     *
     * **Render-time only.** This value is never written into a pin: the directory can arrive
     * later (another machine's `.dsh/sessions` copied in), and a stored flag would stay wrong
     * forever.
     */
    function sessionPresence(context, sessionId) {
      if (!sessionId) return 'unknown';
      let sessions = null;
      try {
        sessions = context?.get?.('sessions') ?? null;
      } catch {
        return 'unknown';
      }
      const snapshot = (() => {
        try {
          return sessions?.list?.getSnapshot?.() ?? null;
        } catch {
          return null;
        }
      })();
      if (!snapshot) return 'unknown';
      if (typeof snapshot.phase === 'string' && snapshot.phase !== 'ready') return 'unknown';
      const byId = backupObject(snapshot.byId) ? snapshot.byId : null;
      if (!byId) return 'unknown';
      if (byId[String(sessionId)]) return 'present';
      // An empty directory means "not loaded yet", not "no Sessions".
      return Object.keys(byId).length === 0 ? 'unknown' : 'missing';
    }
    /**
     * Download a backup, or copy it when the browser refuses the download.
     *
     * The same dual channel the markdown outline uses. A refused download that reports success
     * is the exact lie this plugin has been removing, so the fallback says what happened.
     */
    async function exportBackupJson(scopeId) {
      try {
        const backup = buildBackup(scopeId);
        if (!backup) {
          return { ok: false, message: '右侧栏没有打开的对话：先打开它再导出本会话，或改用「导出全部」' };
        }
        let pins = 0;
        for (const entry of Object.values(backup.data.sessions)) pins += entry.pins.length;
        // Summaries count too: a conversation whose pins were deleted can still own a summary.
        const summaries = backup.data.summaries?.length ?? 0;
        if (pins === 0 && summaries === 0) {
          return { ok: false, message: scopeId ? '这个对话里没有可导出的片段或总结' : '没有可导出的片段' };
        }
        const text = formatBackupFile(backup);
        const name = backupFileName(new Date());
        // Say which scope produced the file: two exports a minute apart are otherwise
        // indistinguishable, and "did I export everything or just this conversation?" is
        // exactly the question a file name cannot answer.
        const scopeLabel = scopeId === undefined ? '全部' : '本会话';
        try {
          const blob = new Blob([text], { type: 'application/json;charset=utf-8' });
          const url = URL.createObjectURL(blob);
          const anchor = document.createElement('a');
          anchor.href = url;
          anchor.download = name;
          document.body.appendChild(anchor);
          anchor.click();
          anchor.remove();
          window.setTimeout(() => URL.revokeObjectURL(url), 10_000);
          return { ok: true, message: `已导出${scopeLabel} ${pins} 条到 ${name}`, file: name, pins, scope: scopeLabel };
        } catch (error) {
          console.error('[dsh-pins] 备份下载失败，改复制到剪贴板', error);
          try {
            if (!navigator.clipboard?.writeText) throw new Error('clipboard unavailable');
            await navigator.clipboard.writeText(text);
            return { ok: true, message: `下载被拒绝，已把${scopeLabel}备份（${pins} 条）复制到剪贴板`, pins, via: 'clipboard', scope: scopeLabel };
          } catch {
            return { ok: false, message: '导出失败：浏览器既不允许下载也不允许写剪贴板' };
          }
        }
      } catch (error) {
        console.error('[dsh-pins] 导出备份失败', error);
        return { ok: false, message: `导出失败：${String(error?.message ?? error)}` };
      }
    }

    /** Download one JSON artefact (import report); same channel, smaller payload. */
    function downloadJson(name, value) {
      try {
        const text = JSON.stringify(value, null, 2);
        const blob = new Blob([text], { type: 'application/json;charset=utf-8' });
        const url = URL.createObjectURL(blob);
        const anchor = document.createElement('a');
        anchor.href = url;
        anchor.download = name;
        document.body.appendChild(anchor);
        anchor.click();
        anchor.remove();
        window.setTimeout(() => URL.revokeObjectURL(url), 10_000);
        // A download cannot be observed from here: this says what was asked for, not that a
        // file arrived. Claiming "已保存" when the browser blocked it is the lie being removed.
        return { ok: true, message: `已发起下载：${name}（没有看到文件的话，检查浏览器是否拦截了下载）` };
      } catch (error) {
        console.error('[dsh-pins] 下载失败', error);
        return { ok: false, message: `下载被拒绝：${String(error?.message ?? error)}` };
      }
    }

    /** The exact bytes that go into the file: stable key order, two-space indent. */
    function formatBackupFile(backup) {
      return JSON.stringify(backup, null, 2);
    }

    /** `dsh-pins-backup-20261122-1435.json` */
    function backupFileName(stamp) {
      const pad = (value) => String(value).padStart(2, '0');
      return `dsh-pins-backup-${stamp.getFullYear()}${pad(stamp.getMonth() + 1)}${pad(stamp.getDate())}-${pad(stamp.getHours())}${pad(stamp.getMinutes())}.json`;
    }

    //#endregion

    //#region summaries (assets built from pinned passages)

    /** Summary assets live in their own key: a pin commit must never rewrite them. */
    const SUMMARIES_KEY = 'dsh-pins/summaries';
    const SUMMARIES_VERSION = 1;
    /** The editable prompt template; its default ships in this file and is always available. */
    const PROMPT_KEY = 'dsh-pins/prompt';
    const MAX_SUMMARIES = 500;
    /** Drafts are scratch space: keep them for a day, then let them go on the next load. */
    const SUMMARY_DRAFT_TTL_MS = 24 * 60 * 60 * 1000;

    function summaryLastActivity(item) {
      return Math.max(Number(item?.createdAt) || 0, Number(item?.editedAt) || 0);
    }
    const MAX_SUMMARY_BODY = 20000;
    const MAX_SUMMARY_TITLE = 120;
    /** Per-source excerpt kept with a summary: enough to recognise it after the pin is gone. */
    const MAX_SUMMARY_EXCERPT = 200;
    const MAX_SUMMARY_SOURCES = 200;

    /**
     * The prompt the "copy prompt" mode hands over.
     *
     * `{{sources}}` is where the selected passages go. The rest is deliberately strict about
     * grounding: a summary that invents material is worse than no summary, because it gets
     * filed as an asset and trusted later.
     */
    const DEFAULT_SUMMARY_PROMPT = `你是一个只基于给定材料写作的助理。下面是从我的对话里固定下来的片段，每条都带来源编号。

任务：把它们综合成一篇结构化的总结。

要求：
1. **只使用下面的片段**，不要引入片段之外的事实、常识补充或猜测。
2. 第一行只写一个概括全文主题的短标题；不要用 Markdown 修饰这个标题（不要 #、**、> 等），也不要写"标题："这类前缀。
3. 空一行后从第三行开始写正文，正文用 Markdown：先一段 2-3 句的概览，再按主题分点；每个要点末尾用 [来源 n] 标注依据。
4. 片段可能零散、重复或互相矛盾：合并重复，矛盾处并列说明，不要替我裁决。
5. 保留关键细节（数字、条件、结论），删掉寒暄与过程性废话。
6. 如果片段不足以支撑某个结论，直接写"材料不足"，不要补全。
7. 不要输出"好的""以下是总结"这类开场白；第一行就是标题，第二行留空，第三行开始正文。

下面是片段：

{{sources}}`;

    /**
     * The default before 1.4.1. Older builds only wrote PROMPT_KEY when someone pressed Save;
     * treating that saved copy as a custom template would keep the old title-less prompt
     * forever. Match it exactly so real customizations stay untouched.
     */
    const LEGACY_DEFAULT_SUMMARY_PROMPT = `你是一个只基于给定材料写作的助理。下面是从我的对话里固定下来的片段，每条都带来源编号。

任务：把它们综合成一篇结构化的总结。

要求：
1. **只使用下面的片段**，不要引入片段之外的事实、常识补充或猜测。
2. 片段可能零散、重复或互相矛盾：合并重复，矛盾处并列说明，不要替我裁决。
3. 保留关键细节（数字、条件、结论），删掉寒暄与过程性废话。
4. 用 markdown 输出：先一段 2-3 句的概览，再按主题分点；每个要点末尾用 [来源 n] 标注依据。
5. 如果片段不足以支撑某个结论，直接写"材料不足"，不要补全。
6. 不要输出"好的""以下是总结"这类开场白，直接给正文。

下面是片段：

{{sources}}`;

    /**
     * API mode settings. The endpoint + model live in local storage; the key does not, unless
     * the user ticks "remember" — a credential in plain text deserves an explicit opt-in.
     */
    const API_SETTINGS_KEY = 'dsh-pins/api';
    const API_SECRET_KEY = 'dsh-pins/api-key';

    //#region models (multi-profile)

    const MODELS_KEY = 'dsh-pins/models';
    const MODEL_SECRET_PREFIX = 'dsh-pins/model-key:';
    const LEGACY_MODEL_ID = 'legacy';

    /** `openai` | `anthropic`; an unknown or blank value is guessed from the endpoint. */
    function guessApiFormat(value) {
      const text = String(value ?? '').trim().toLowerCase();
      if (text === 'anthropic') return 'anthropic';
      if (text === 'openai') return 'openai';
      return text.includes('anthropic') || text.endsWith('/messages') ? 'anthropic' : 'openai';
    }

    /** The old single-config shape, read only for migration. Never written again. */
    function readLegacyApiConfig() {
      const raw = readJson(API_SETTINGS_KEY, null);
      const config = backupObject(raw) ? raw : {};
      const endpoint = backupString(config.endpoint, 400);
      const model = backupString(config.model, 120);
      if (endpoint === '' && model === '') return null;
      return {
        id: LEGACY_MODEL_ID,
        name: '默认模型',
        endpoint,
        model,
        format: guessApiFormat(config.format || endpoint),
        maxTokens: Math.max(256, Math.min(131072, backupNumber(config.maxTokens, 8192))),
        effort: backupString(config.effort, 400),
        remember: config.rememberKey === true,
      };
    }

    /** One model entry. Empty endpoint/model is allowed while editing; generation checks both. */
    function normalizeModelProfile(value) {
      if (!backupObject(value)) return null;
      const model = backupString(value.model, 120);
      return {
        id: backupString(value.id, 80) || newId(),
        name: backupString(value.name, 120) || model || '未命名模型',
        endpoint: backupString(value.endpoint, 400),
        format: guessApiFormat(value.format || value.endpoint),
        model,
        maxTokens: Math.max(256, Math.min(131072, backupNumber(value.maxTokens, 8192))),
        effort: backupString(value.effort, 400),
        remember: value.remember === true,
      };
    }

    /**
     * The model list, with the legacy single config migrated in when the list is empty.
     *
     * Migration is a read, not a write: the old keys are left untouched, so a downgrade still
     * finds its configuration exactly as it was.
     */
    function readModelsState() {
      const raw = readJson(MODELS_KEY, null);
      const items = [];
      if (backupObject(raw) && Array.isArray(raw.items)) {
        for (const value of raw.items) {
          const model = normalizeModelProfile(value);
          if (model) items.push(model);
        }
      }
      // Migrate only when this machine has no models state at all. An empty `items` is not
      // the same thing: deleting the last model leaves an empty list, and falling back to the
      // legacy keys (which are never cleaned up) would resurrect the profile just deleted.
      if (raw === null) {
        const legacy = readLegacyApiConfig();
        if (legacy) items.push(legacy);
      }
      const wanted = backupObject(raw) ? backupString(raw.selectedId, 80) : '';
      const selectedId = items.some((model) => model.id === wanted) ? wanted : (items[0]?.id ?? '');
      return { version: 1, selectedId, items };
    }

    /** The model a generation would use right now. */
    function selectedModel() {
      const state = readModelsState();
      return state.items.find((model) => model.id === state.selectedId) ?? state.items[0] ?? null;
    }

    /** Announce that the model list or a key changed, so every open surface re-reads it. */
    function notifyModelsChanged() {
      try {
        PINS_EVENTS.dispatchEvent(new Event('models-changed'));
      } catch (error) {
        console.warn('[dsh-pins] 广播模型变更失败', error);
      }
    }

    /** One write path for the models key: persist, then tell the open surfaces. */
    function writeModelsFile(state) {
      const ok = writeJson(MODELS_KEY, state);
      if (ok) notifyModelsChanged();
      return ok;
    }

    function selectModel(id) {
      const state = readModelsState();
      if (!state.items.some((model) => model.id === id)) return false;
      return writeModelsFile({ ...state, selectedId: id });
    }

    /** Add an empty model and make it current; the user fills it in the settings page. */
    function addModel() {
      const state = readModelsState();
      const model = normalizeModelProfile({ id: newId(), name: `新模型 ${state.items.length + 1}`, maxTokens: 8192 });
      const saved = writeModelsFile({ version: 1, selectedId: model.id, items: [...state.items, model] });
      return saved ? model : null;
    }

    /** Copy a model profile under a new id; the key is deliberately not copied. */
    function duplicateModel(id) {
      const state = readModelsState();
      const source = state.items.find((model) => model.id === id) ?? null;
      if (!source) return null;
      const copy = normalizeModelProfile({ ...source, id: newId(), name: `${source.name} 副本`.slice(0, 120), remember: false });
      if (!copy) return null;
      return writeModelsFile({ ...state, items: [...state.items, copy] }) ? copy : null;
    }

    /** Models as they go into a backup: no key, and no `remember` claim a new machine cannot honour. */
    function exportableModels() {
      const state = readModelsState();
      return {
        version: 1,
        selectedId: state.selectedId,
        items: state.items.map((model) => ({
          id: model.id,
          name: model.name,
          endpoint: model.endpoint,
          format: model.format,
          model: model.model,
          maxTokens: model.maxTokens,
          effort: model.effort,
        })),
      };
    }

    /** Remove a model; the selection falls back to the first remaining one (or empty). */
    function deleteModel(id) {
      const state = readModelsState();
      const items = state.items.filter((model) => model.id !== id);
      if (items.length === state.items.length) return false;
      const selectedId = items.some((model) => model.id === state.selectedId) ? state.selectedId : (items[0]?.id ?? '');
      if (!writeModelsFile({ version: 1, selectedId, items })) return false;
      // The key is stored under the model id, not inside the profile: deleting the profile would
      // otherwise leave a credential behind that nothing on screen can reach or clear.
      try {
        globalThis.localStorage?.removeItem(MODEL_SECRET_PREFIX + id);
        globalThis.sessionStorage?.removeItem(MODEL_SECRET_PREFIX + id);
        if (id === LEGACY_MODEL_ID) {
          // The migrated profile also reads the pre-1.2 single-key location. After migration the
          // models list exists, so nothing will read that copy again — a credential kept for a
          // model that no longer exists anywhere.
          globalThis.localStorage?.removeItem(API_SECRET_KEY);
          globalThis.sessionStorage?.removeItem(API_SECRET_KEY);
        }
      } catch {
        /* a storage that refuses to delete cannot hold the key either */
      }
      return true;
    }

    /** One model's key: remembered copy first, then this tab's copy. */
    function modelKeyFor(id) {
      try {
        const value =
          globalThis.localStorage?.getItem(MODEL_SECRET_PREFIX + id) ||
          globalThis.sessionStorage?.getItem(MODEL_SECRET_PREFIX + id) ||
          '';
        // A key is never JSON. A value that parses like one means something else wrote here
        // (an import, a migration, a hand edit); showing it in a password field would tell
        // the user "the key is filled" when it is not.
        const head = value.trim().charCodeAt(0);
        // 123 = '{', 91 = '[' — compared as codes so no brace literal can confuse tooling.
        if (head === 123 || head === 91) {
          console.warn('[dsh-pins] 存储里的 API key 看起来是 JSON，已忽略', { modelId: id });
          return '';
        }
        return value;
      } catch {
        return '';
      }
    }

    /** The settings-facing shape: the selected model plus the old `rememberKey` name. */
    function readApiConfig() {
      const model = selectedModel();
      if (!model) return { endpoint: '', model: '', maxTokens: 8192, effort: '', rememberKey: false, format: 'openai' };
      return { ...model, rememberKey: model.remember };
    }

    /** The settings-facing shape for one model id, which need not be the selected model. */
    function apiConfigFor(id) {
      const model = readModelsState().items.find((item) => item.id === id) ?? null;
      if (!model) {
        return { id: '', name: '', endpoint: '', model: '', maxTokens: 8192, effort: '', rememberKey: false, format: 'openai' };
      }
      return { ...model, rememberKey: model.remember };
    }

    /**
     * Save one model's fields.
     *
     * Without `modelId` this behaves as before: the selected model, creating the list entry when
     * it came from migration. With `modelId` it edits exactly that entry and leaves the default
     * alone — opening a card to change its key must not silently make it the model generations use.
     */
    function saveApiConfig(patch, modelId) {
      const state = readModelsState();
      const wanted = typeof modelId === 'string' && modelId !== '' ? modelId : '';
      if (wanted !== '') {
        const editing = state.items.find((model) => model.id === wanted) ?? null;
        if (!editing) return false;
        const next = normalizeModelProfile({
          ...editing,
          ...(backupObject(patch) ? patch : {}),
          id: editing.id,
          remember: patch?.rememberKey === true,
        });
        if (!next) return false;
        const items = state.items.map((model) => (model.id === editing.id ? next : model));
        return writeModelsFile({ version: 1, selectedId: state.selectedId, items });
      }
      const current = selectedModel();
      const next = normalizeModelProfile({
        ...(current ?? { id: newId(), name: '默认模型' }),
        ...(backupObject(patch) ? patch : {}),
        remember: patch?.rememberKey === true,
      });
      if (!next) return false;
      const items = current
        ? state.items.map((model) => (model.id === current.id ? next : model))
        : [...state.items, next];
      return writeModelsFile({ version: 1, selectedId: next.id, items });
    }

    /** The selected model's key; apiKeyFor already handles the legacy location. */
    function selectedApiKey() {
      const model = selectedModel();
      if (!model) return '';
      return apiKeyFor(model.id);
    }

    /** The pre-multi-model key location, for the migrated profile only. */
    function legacyApiKey() {
      try {
        return globalThis.localStorage?.getItem(API_SECRET_KEY) || globalThis.sessionStorage?.getItem(API_SECRET_KEY) || '';
      } catch {
        return '';
      }
    }

    /** One model's key: remembered copy first, this tab's copy second, legacy location for the migrated entry. */
    function apiKeyFor(id) {
      if (typeof id !== 'string' || id === '') return '';
      const direct = modelKeyFor(id);
      if (direct !== '') return direct;
      if (id === LEGACY_MODEL_ID) return legacyApiKey();
      return '';
    }

    function readApiKey() {
      return selectedApiKey();
    }

    /**
     * Always kept for this tab; persisted only when the user asked to remember it.
     * With `modelId`, writes that model's key instead of the selected model's.
     */
    function saveApiKey(value, remember, modelId) {
      const state = readModelsState();
      const wanted = typeof modelId === 'string' && modelId !== '' ? modelId : '';
      const model = wanted !== '' ? state.items.find((item) => item.id === wanted) ?? null : selectedModel();
      if (!model) return false;
      const key = typeof value === 'string' ? value.trim() : '';
      try {
        const storageKey = MODEL_SECRET_PREFIX + model.id;
        if (key === '') globalThis.sessionStorage?.removeItem(storageKey);
        else globalThis.sessionStorage?.setItem(storageKey, key);
        if (remember && key !== '') globalThis.localStorage?.setItem(storageKey, key);
        else globalThis.localStorage?.removeItem(storageKey);
        // The migrated profile also reads the old single-key location as a fallback. Leaving
        // that copy behind is why deleting the key did not stick: the next read "found" it
        // again. Clear it whenever this model is written, empty or not.
        if (model.id === LEGACY_MODEL_ID) {
          globalThis.localStorage?.removeItem(API_SECRET_KEY);
          globalThis.sessionStorage?.removeItem(API_SECRET_KEY);
        }
        notifyModelsChanged();
        return true;
      } catch (error) {
        console.error('[dsh-pins] 保存 API key 失败', error);
        return false;
      }
    }

    /** True when at least one model has endpoint + model + key, regardless of selection. */
    function anyModelConfigured() {
      return readModelsState().items.some((model) => {
        const key = apiKeyFor(model.id);
        return model.endpoint !== '' && model.model !== '' && key !== '';
      });
    }

    /** The model that produced a summary: stored id first, then a name match for old records. */
    function summaryModelId(item) {
      const state = readModelsState();
      const direct = state.items.find((model) => model.id === item?.modelId);
      if (direct) return direct.id;
      const byName = state.items.find((model) => model.model !== '' && model.model === item?.model);
      return byName?.id ?? '';
    }

    /**
     * Resolve the model a regenerate should use.
     *
     * Three cases, and every one of them is named in the confirm dialog:
     *   1. the summary records a model and it still works → use it;
     *   2. no model recorded (paste-created) or the recorded one is gone → current default;
     *   3. no recorded model and the default is unusable → the first working model, because
     *      there is no "original" to respect and refusing would only strand the user.
     * A recorded-but-unusable model never silently becomes another one: that goes to case 2,
     * which the dialog explains.
     */
    function resolveRegenerateModel(item) {
      const state = readModelsState();
      const nameOf = (id) => state.items.find((model) => model.id === id)?.name ?? '模型';
      const originalId = summaryModelId(item);
      if (originalId !== '' && modelReady(originalId)) {
        return { modelId: originalId, reason: '' };
      }
      const fallback = selectedModel();
      if (fallback && modelReady(fallback.id)) {
        return {
          modelId: fallback.id,
          reason:
            originalId === ''
              ? '这条总结没有记录模型（可能是粘贴生成的），将使用当前默认模型'
              : '原模型当前不可用，将使用当前默认模型',
        };
      }
      const any = firstConfiguredModelId();
      if (originalId === '' && any !== '') {
        return {
          modelId: any,
          reason: '这条总结没有记录模型，当前默认模型也不可用，将使用「' + nameOf(any) + '」',
        };
      }
      return { modelId: '', reason: '这条总结的模型和当前默认模型都不可用：去设置 › 模型管理里填好 key 再试' };
    }

    /** The first usable model id, for actions not tied to the selection. */
    function firstConfiguredModelId() {
      const model = readModelsState().items.find((item) => {
        const key = apiKeyFor(item.id);
        return item.endpoint !== '' && item.model !== '' && key !== '';
      });
      return model?.id ?? '';
    }

    /** True when the model with this id has endpoint + request model + key. */
    function modelReady(id) {
      const model = readModelsState().items.find((item) => item.id === id) ?? null;
      if (!model) return false;
      return model.endpoint !== '' && model.model !== '' && apiKeyFor(model.id) !== '';
    }

    /** True when a request could run with the selected model. */
    function apiConfigured() {
      const model = selectedModel();
      return Boolean(model && model.endpoint !== '' && model.model !== '' && selectedApiKey() !== '');
    }

    //#endregion


    /**
     * Extra request parameters, typed by hand because vendors disagree on the shape:
     * `high` becomes `reasoning_effort` (OpenAI style), a JSON object is merged as-is
     * (Anthropic-style thinking blocks), and empty sends nothing extra.
     */
    const API_RESERVED_PARAMS = new Set(['messages', 'model', 'max_tokens', 'max_completion_tokens']);

    function parseApiExtraParams(text) {
      const raw = String(text ?? '').trim();
      if (raw === '') return { ok: true, value: null };
      if (raw.startsWith('{')) {
        try {
          const parsed = JSON.parse(raw);
          if (!backupObject(parsed)) return { ok: false, error: '要写成一个 JSON 对象' };
          return { ok: true, value: parsed };
        } catch {
          return { ok: false, error: 'JSON 写错了（生成时会直接报错，先在这里改对）' };
        }
      }
      return { ok: true, value: { reasoning_effort: raw } };
    }

    /** A readable error for a failed HTTP status; the UI shows this text verbatim. */
    function apiErrorFor(status, bodyText) {
      const detail = (() => {
        try {
          const parsed = JSON.parse(bodyText);
          return String(parsed?.error?.message ?? parsed?.message ?? '');
        } catch {
          return '';
        }
      })();
      const suffix = detail ? `（${detail.slice(0, 120)}）` : '';
      if (status === 401 || status === 403) return new Error(`key 无效或没有权限${suffix}`);
      if (status === 404) return new Error(`地址不对（404）：确认端点包含完整路径${suffix}`);
      if (status === 413) return new Error(`内容太长，被服务端拒绝${suffix}`);
      if (status === 429) return new Error(`被限流了（429），稍等再试${suffix}`);
      if (status >= 500) return new Error(`服务端错误（${status}），稍后重试${suffix}`);
      return new Error(`请求失败（${status}）${suffix}`);
    }

    /**
     * One summarization request.
     *
     * Two wire formats, because an endpoint's format is a property of the endpoint: DeepSeek's
     * Anthropic-compatible URL is the standard example of a key that works there and nowhere
     * else. No streaming, no tools, no model routing — one prompt in, one block of text out.
     */
    async function requestSummary(config, key, prompt, signal) {
      const format = guessApiFormat(config.format || config.endpoint);
      const endpoint = String(config.endpoint ?? '').trim();
      if (endpoint === '') throw new Error('还没有填 API 地址');
      const headers = { 'content-type': 'application/json' };
      let body;
      if (format === 'anthropic') {
        headers['x-api-key'] = key;
        headers['anthropic-version'] = '2023-06-01';
        // Browser callers must opt in explicitly; without it the API refuses cross-origin.
        headers['anthropic-dangerous-direct-browser-access'] = 'true';
        body = {
          model: config.model,
          max_tokens: config.maxTokens,
          messages: [{ role: 'user', content: [{ type: 'text', text: prompt }] }],
        };
      } else {
        headers.authorization = `Bearer ${key}`;
        // No temperature: some reasoning models reject it outright, and the provider default is
        // a fine answer for a summary. One less field that can fail a request.
        body = {
          model: config.model,
          max_tokens: config.maxTokens,
          messages: [{ role: 'user', content: prompt }],
        };
      }
      const extra = parseApiExtraParams(config.effort);
      if (!extra.ok) throw new Error(`思考强度 / 附加参数：${extra.error}`);
      if (extra.value) {
        for (const [key, value] of Object.entries(extra.value)) {
          if (API_RESERVED_PARAMS.has(key)) throw new Error(`附加参数不能覆盖 ${key}`);
          body[key] = value;
        }
      }
      const response = await fetch(endpoint, { method: 'POST', headers, body: JSON.stringify(body), signal });
      const text = await response.text();
      if (!response.ok) throw apiErrorFor(response.status, text);
      let data = null;
      try {
        data = JSON.parse(text);
      } catch {
        throw new Error('返回的内容不是 JSON：检查地址是否指向了网页而不是 API');
      }
      const content =
        format === 'anthropic'
          ? (Array.isArray(data?.content) ? data.content.filter((part) => part?.type === 'text').map((part) => part.text).join('') : '')
          : String(data?.choices?.[0]?.message?.content ?? '');
      if (content.trim() === '') {
        const finish = String(data?.choices?.[0]?.finish_reason ?? '');
        const reasoned = Boolean(data?.choices?.[0]?.message?.reasoning_content);
        if (finish === 'length') {
          throw new Error(
            `回答被输出上限截断（${config.maxTokens} tokens）${reasoned ? '，思考过程把额度用完了' : ''}：把「输出上限」调大，或换用非思考模型（例如 deepseek-chat）`,
          );
        }
        if (reasoned) throw new Error('这个模型只返回了思考过程，没有给正文：换用非思考模型（例如 deepseek-chat）再试');
        throw new Error('模型没有返回正文（空内容）');
      }
      return content.trim();
    }

    /** finish_reason values that mean the model finished on its own instead of being cut off. */
    const STREAM_TERMINAL_FINISH = new Set(['stop', 'end_turn', 'stop_sequence']);

    /**
     * Stream one summary.
     *
     * Both wire formats answer with SSE, in different event shapes; some gateways ignore
     * `stream` and send a single JSON body, which is handled as a fallback. Deltas are pushed
     * to `onDelta` as they arrive so the modal can show words instead of a spinner.
     */
    async function streamSummary(config, key, prompt, signal, onDelta) {
      const format = guessApiFormat(config.format || config.endpoint);
      const endpoint = String(config.endpoint ?? '').trim();
      if (endpoint === '') throw new Error('还没有填 API 地址');
      const headers = { 'content-type': 'application/json' };
      let body;
      if (format === 'anthropic') {
        headers['x-api-key'] = key;
        headers['anthropic-version'] = '2023-06-01';
        headers['anthropic-dangerous-direct-browser-access'] = 'true';
        body = {
          model: config.model,
          max_tokens: config.maxTokens,
          stream: true,
          messages: [{ role: 'user', content: [{ type: 'text', text: prompt }] }],
        };
      } else {
        headers.authorization = `Bearer ${key}`;
        body = {
          model: config.model,
          max_tokens: config.maxTokens,
          stream: true,
          messages: [{ role: 'user', content: prompt }],
        };
      }
      const extra = parseApiExtraParams(config.effort);
      if (!extra.ok) throw new Error(`思考强度 / 附加参数：${extra.error}`);
      if (extra.value) {
        for (const [name, value] of Object.entries(extra.value)) {
          if (API_RESERVED_PARAMS.has(name)) throw new Error(`附加参数不能覆盖 ${name}`);
          body[name] = value;
        }
      }
      const response = await fetch(endpoint, { method: 'POST', headers, body: JSON.stringify(body), signal });
      const contentType = response.headers.get('content-type') ?? '';
      const readJsonContent = (data) =>
        format === 'anthropic'
          ? (Array.isArray(data?.content) ? data.content.filter((part) => part?.type === 'text').map((part) => part.text).join('') : '')
          : String(data?.choices?.[0]?.message?.content ?? '');
      if (!response.ok) {
        const text = await response.text();
        throw apiErrorFor(response.status, text);
      }
      if (!contentType.includes('text/event-stream') || !response.body) {
        const text = await response.text();
        let data = null;
        try {
          data = JSON.parse(text);
        } catch {
          throw new Error('返回的内容不是 JSON：检查地址是否指向了网页而不是 API');
        }
        const content = readJsonContent(data);
        if (content.trim() === '') throw new Error('模型没有返回正文（空内容）');
        onDelta(content);
        return content.trim();
      }
      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let buffer = '';
      let out = '';
      // The stream's own verdict: a finish_reason, and whether a terminal marker arrived at all.
      let finish = '';
      let terminal = false;
      let bad = 0;
      const handleLine = (line) => {
        const trimmed = line.trim();
        if (!trimmed.startsWith('data:')) return;
        const payload = trimmed.slice(5).trim();
        if (payload === '') return;
        if (payload === '[DONE]') {
          terminal = true;
          return;
        }
        let event = null;
        try {
          event = JSON.parse(payload);
        } catch {
          // Gateways interleave keep-alives and comments; a line like that is counted, not fatal.
          bad += 1;
          return;
        }
        if (event?.type === 'message_stop') terminal = true;
        const reason = event?.choices?.[0]?.finish_reason ?? event?.delta?.stop_reason;
        if (reason !== undefined && reason !== null && reason !== '') finish = String(reason);
        let delta = '';
        if (format === 'anthropic') {
          if (event?.type === 'content_block_delta' && event?.delta?.type === 'text_delta') delta = String(event.delta.text ?? '');
        } else {
          delta = String(event?.choices?.[0]?.delta?.content ?? '');
        }
        if (delta !== '') {
          out += delta;
          onDelta(delta);
        }
      };
      for (;;) {
        const { done: finished, value } = await reader.read();
        if (finished) break;
        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split('\n');
        buffer = lines.pop() ?? '';
        for (const line of lines) handleLine(line);
      }
      // The decoder can still hold the tail of a multi-byte character split across chunks.
      const tail = decoder.decode();
      if (tail !== '') buffer += tail;
      if (buffer !== '') handleLine(buffer);
      // A stream that stops with no finish_reason and no terminal marker is a dropped connection,
      // not an answer: the text looks complete and the summary would record half of it silently.
      // These verdicts come before the empty-body one: a thinking model that burns the whole
      // budget reports "truncated", not "empty", which is the same thing the non-streaming path
      // says — and it is the diagnosis the user can act on.
      if (finish === '' && !terminal) {
        throw new Error('连接在收到结束标记之前断开了：这次输出可能不完整，请重试；若反复出现，检查网关是否支持流式返回');
      }
      if (finish !== '' && !STREAM_TERMINAL_FINISH.has(finish)) {
        throw new Error(`输出被截断（finish_reason: ${finish}）：把「输出上限」调大，或换用非思考模型（例如 deepseek-chat）`);
      }
      if (out.trim() === '') throw new Error('模型没有返回正文（流式响应为空）');
      if (bad > 0) {
        // Partial success is still worth keeping, but the warning travels with the body — a note
        // that only flashed in the modal would be gone the moment the summary is saved.
        const note = `（本次有 ${bad} 段响应没能解析，正文可能不完整，建议重新生成）`;
        out += `\n\n${note}`;
        onDelta(`\n\n${note}`);
      }
      return out.trim();
    }

    /** One source record as stored with a summary. */
    function normalizeSummarySource(value) {
      if (!backupObject(value)) return null;
      const sessionId = backupString(value.sessionId, 200);
      const pinId = backupString(value.pinId, 200);
      if (sessionId === '' || pinId === '') return null;
      return {
        sessionId,
        pinId,
        sessionTitle: backupString(value.sessionTitle, MAX_SUMMARY_TITLE),
        turn: backupNumber(value.turn, 0),
        excerpt: backupString(value.excerpt, MAX_SUMMARY_EXCERPT),
        capturedAt: backupNumber(value.capturedAt, 0),
      };
    }

    /** One summary record; `body` is the only required content field. */
    function normalizeSummary(value) {
      if (!backupObject(value)) return null;
      const id = backupString(value.id, 200);
      if (id === '') return null;
      const body = backupString(value.body, MAX_SUMMARY_BODY);
      if (body === '') return null;
      const sources = [];
      for (const raw of Array.isArray(value.sources) ? value.sources : []) {
        const source = normalizeSummarySource(raw);
        if (source) sources.push(source);
        if (sources.length >= MAX_SUMMARY_SOURCES) break;
      }
      return {
        id,
        title: backupString(value.title, MAX_SUMMARY_TITLE) || '未命名总结',
        body,
        createdAt: backupNumber(value.createdAt, Date.now()),
        editedAt: backupNumber(value.editedAt, 0) || 0,
        model: backupString(value.model, 80),
        // Which profile produced it. Without this, "regenerate" had to guess — and guessing
        // is exactly how a disabled model silently came back to life.
        modelId: backupString(value.modelId, 80),
        draft: value.draft === true,
        sources,
      };
    }

    /** The whole summaries key, tolerant of anything on disk. */
    function normalizeSummariesState(raw) {
      const source = backupObject(raw) && Array.isArray(raw.items) ? raw.items : [];
      const items = [];
      const seen = new Set();
      const now = Date.now();
      for (const value of source) {
        const summary = normalizeSummary(value);
        if (!summary || seen.has(summary.id)) continue;
        // Expired drafts are dropped on read, not on a timer: a background timer would have to
        // run while the page is open just to delete something nobody is looking at.
        if (summary.draft && now - summaryLastActivity(summary) > SUMMARY_DRAFT_TTL_MS) {
          console.info('[dsh-pins] 过期草稿已清理', { id: summary.id, at: new Date(summaryLastActivity(summary)).toISOString() });
          continue;
        }
        seen.add(summary.id);
        items.push(summary);
        if (items.length >= MAX_SUMMARIES) break;
      }
      return { version: SUMMARIES_VERSION, items };
    }

    /**
     * The summary assets store.
     *
     * Small on purpose: summaries are written wholesale (one key) and read as a list, so a store
     * with `add` / `update` / `remove` / `reload` is all the rest of the plugin needs.
     */
    function createSummaryStore() {
      let state = normalizeSummariesState(readJson(SUMMARIES_KEY, null));
      const listeners = new Set();
      const notify = () => {
        for (const listener of listeners) {
          try {
            listener();
          } catch (error) {
            console.error('[dsh-pins] 总结订阅者出错', error);
          }
        }
      };
      const write = (next) => {
        state = next;
        let ok = true;
        try {
          globalThis.localStorage?.setItem(SUMMARIES_KEY, JSON.stringify(state));
        } catch (error) {
          ok = false;
          console.error('[dsh-pins] 保存总结失败', error);
        }
        notify();
        return ok;
      };
      return {
        subscribe(listener) {
          listeners.add(listener);
          return () => listeners.delete(listener);
        },
        items() {
          return state.items;
        },
        get(id) {
          return state.items.find((item) => item.id === id) ?? null;
        },
        add(summary) {
          const normalized = normalizeSummary(summary);
          if (!normalized) return null;
          return write({ ...state, items: [normalized, ...state.items] }) ? normalized : null;
        },
        update(id, patch) {
          const current = state.items.find((item) => item.id === id);
          if (!current) return null;
          const next = normalizeSummary({ ...current, ...patch, id, editedAt: Date.now() });
          if (!next) return null;
          return write({ ...state, items: state.items.map((item) => (item.id === id ? next : item)) }) ? next : null;
        },
        remove(id) {
          if (!state.items.some((item) => item.id === id)) return false;
          return write({ ...state, items: state.items.filter((item) => item.id !== id) });
        },
        /** Re-read from storage, for paths that wrote the key by hand (import). */
        reload() {
          state = normalizeSummariesState(readJson(SUMMARIES_KEY, null));
          notify();
          return state;
        },
      };
    }

    const summaryStore = createSummaryStore();

    /** The template in use: the user's edit if there is one, else the shipped default. */
    function readPromptTemplate() {
      const saved = readJson(PROMPT_KEY, null);
      if (typeof saved !== 'string' || saved.trim() === '') return DEFAULT_SUMMARY_PROMPT;
      // A template saved from the old built-in default is not a customization; upgrade it.
      return saved.replace(/\r\n?/g, '\n').trim() === LEGACY_DEFAULT_SUMMARY_PROMPT.trim()
        ? DEFAULT_SUMMARY_PROMPT
        : saved;
    }

    /** Save (or clear, when empty) the edited template. The default is never deleted. */
    function savePromptTemplate(text) {
      const value = typeof text === 'string' ? text : '';
      try {
        if (value.trim() === '') globalThis.localStorage?.removeItem(PROMPT_KEY);
        else globalThis.localStorage?.setItem(PROMPT_KEY, JSON.stringify(value));
        return true;
      } catch (error) {
        console.error('[dsh-pins] 保存提示词失败', error);
        return false;
      }
    }

    /** One numbered source block: where it came from, then the passage. */
    function summarySourceBlock(source, index) {
      const where = source?.turn ? ` · 第 ${source.turn} 轮` : '';
      return [`[来源 ${index}] 会话「${source?.sessionTitle || '未命名'}」${where}`, '"""', String(source?.text ?? '').trim(), '"""'].join('\n');
    }

    /**
     * Fill the template with the selected passages.
     *
     * The placeholder is honoured when present; when the user deletes it the blocks are appended
     * rather than dropped — editing the prompt must not silently discard the material.
     */
    function buildSummaryPrompt(template, sources) {
      const blocks = (Array.isArray(sources) ? sources : []).map((source, index) => summarySourceBlock(source, index + 1)).join('\n\n');
      const base = typeof template === 'string' && template.trim() !== '' ? template : DEFAULT_SUMMARY_PROMPT;
      if (base.includes('{{sources}}')) return base.replace('{{sources}}', blocks);
      return `${base.trimEnd()}\n\n${blocks}`;
    }

    /** How much of a summary may be embedded into a message; configurable, default 3000. */
    const SUMMARY_QUOTE_LIMIT_KEY = 'dsh-pins/summary-quote-limit';
    const SUMMARY_QUOTE_LIMIT_DEFAULT = 3000;
    const SUMMARY_QUOTE_LIMIT_MAX = 131072;

    function readSummaryQuoteLimit() {
      const saved = readJson(SUMMARY_QUOTE_LIMIT_KEY, null);
      const value = typeof saved === 'number' && Number.isFinite(saved) ? saved : SUMMARY_QUOTE_LIMIT_DEFAULT;
      return Math.max(200, Math.min(SUMMARY_QUOTE_LIMIT_MAX, Math.round(value)));
    }

    function saveSummaryQuoteLimit(value) {
      const number = Number(value);
      const clean = Number.isFinite(number) ? Math.max(200, Math.min(SUMMARY_QUOTE_LIMIT_MAX, Math.round(number))) : SUMMARY_QUOTE_LIMIT_DEFAULT;
      writeJson(SUMMARY_QUOTE_LIMIT_KEY, clean);
      return clean;
    }

    /** The origin line of a quoted summary: what it is and where it came from. */
    function summaryOrigin(item) {
      const conversations = new Set((item.sources ?? []).map((source) => source.sessionId)).size;
      const when = new Date(item.createdAt || Date.now());
      const pad = (value) => String(value).padStart(2, '0');
      return `总结「${item.title}」· ${when.getFullYear()}-${pad(when.getMonth() + 1)}-${pad(when.getDate())} · ${conversations} 个对话 · ${(item.sources ?? []).length} 条片段`;
    }

    /**
     * The quote body for one summary.
     *
     * The cap is a setting because "embed the whole thing" can blow a message (and the model's
     * context) to pieces, while "always cut it" betrays why someone would quote a summary at
     * all. When it does cut, the cut is stated in the text — a silently shortened quote reads
     * as the whole summary.
     */
    function buildSummaryQuote(item) {
      const limit = readSummaryQuoteLimit();
      const body = String(item.body ?? '');
      const truncated = body.length > limit;
      const text = truncated
        ? `${body.slice(0, limit)}\n\n（已截断：全文 ${body.length} 字，这里引用了前 ${limit} 字）`
        : body;
      return { text, origin: summaryOrigin(item), truncated, total: body.length };
    }

    /**
     * A summary title is plain text. Models (and people) often wrap a title in the same
     * Markdown they use for a heading or emphasis, so peel that shell off before filing it.
     * Only the title is cleaned here; the body's Markdown stays untouched.
     */
    function cleanSummaryTitle(value) {
      let title = String(value ?? '')
        .split(/\r?\n/)
        .map((line) => line.trim())
        .find((line) => line !== '') ?? '';
      title = title.replace(/^(?:标题|题目|title)\s*[:：]\s*/i, '').trim();
      for (let pass = 0; pass < 4; pass += 1) {
        const before = title;
        title = title
          .replace(/^#{1,6}\s*/, '')
          .replace(/^>\s*/, '')
          .replace(/^[-+*]\s+/, '')
          .trim();
        for (const mark of ['**', '__', '~~', '*', '_', '`']) {
          if (title.length > mark.length * 2 && title.startsWith(mark) && title.endsWith(mark)) {
            title = title.slice(mark.length, -mark.length).trim();
            break;
          }
        }
        if (title === before) break;
      }
      return title
        .replace(/\*\*(.+?)\*\*/g, '$1')
        .replace(/__(.+?)__/g, '$1')
        .replace(/~~(.+?)~~/g, '$1')
        .replace(/`([^`]+)`/g, '$1')
        .replace(/\s+#+\s*$/, '')
        .replace(/\s+/g, ' ')
        .trim();
    }

    /** Keep a guessed title short; the stored field has a larger hard cap for manual edits. */
    function clipSummaryTitle(value) {
      const title = String(value ?? '').trim();
      return title.length > 40 ? `${title.slice(0, 40).trim()}…` : title;
    }

    /** A title guess from the body: first non-empty line, cleaned and trimmed to the guess cap. */
    function suggestSummaryTitle(body) {
      const title = clipSummaryTitle(cleanSummaryTitle(body));
      return title === '' ? '未命名总结' : title;
    }

    /**
     * Split a model or pasted reply into its title line and the Markdown body. The prompt asks
     * for a plain title on the first line, so storing the whole reply would render the title
     * twice. Only take the first line out of the body when it looks like that title; a model
     * that ignored the prompt and opened with an ordinary sentence must not lose that sentence.
     * A single-line reply has no body to keep apart; leave its text whole.
     */
    function splitSummaryReply(text) {
      const raw = String(text ?? '').replace(/\r\n?/g, '\n').trim();
      if (raw === '') return { title: '', body: '' };
      const lines = raw.split('\n');
      const index = lines.findIndex((line) => cleanSummaryTitle(line) !== '');
      if (index < 0) return { title: '', body: raw };
      const cleaned = cleanSummaryTitle(lines[index]);
      const title = clipSummaryTitle(cleaned);
      const rest = [...lines.slice(0, index), ...lines.slice(index + 1)].join('\n').trim();
      if (rest === '') return { title, body: raw };
      const marked = /^(?:#{1,6}\s*|>\s*|[-+*]\s+|\*\*|__|~~)/.test(lines[index].trim());
      const sentence = /[。！？!?；;：:，,]$/.test(cleaned);
      return marked || (!sentence && cleaned.length <= 60) ? { title, body: rest } : { title, body: raw };
    }

    //#endregion

    //#region quoting into the composer

    /**
     * The quote block that goes into the composer.
     *
     * The content is carried *inside* the message rather than referenced by a pointer.
     * That is the whole design: a pointer would leave the model with a name it cannot
     * resolve, and would rot as soon as whatever it pointed at expired — the same
     * silent decay the storage warning was added to end. A quote is self-contained, so
     * it stays readable in the sent message forever and needs no cache or lifetime.
     */
    function buildQuote(text, origin) {
      const body = quoteBlock(text);
      const block = origin ? `> ${origin}\n${body}` : body;
      // A trailing newline, so the caret that lands after an inserted quote sits on a fresh
      // line. Without it the user's own words continue the quote's last line and read as
      // part of the quoted passage — caught on the first end-to-end chip test, where
      // 「测试，回复你看到的」 came through inside the blockquote. The send path trims the
      // whole draft, so this never reaches the model.
      return `${block}\n`;
    }

    /**
     * Several quoted passages as one markdown block, in the order given.
     *
     * Each passage keeps its own origin line and a blank line separates passages, so
     * two quotes never run together into one in the sent message. `buildQuote` already
     * ends with a newline, so joining with one more newline is the blank line. An empty
     * passage is skipped rather than emitted as a bare `> ` line.
     */
    function buildQuoteBundle(items) {
      const blocks = [];
      for (const item of items ?? []) {
        const text = typeof item?.text === 'string' ? item.text : '';
        if (text.trim() === '') continue;
        blocks.push(buildQuote(text, item?.origin || ''));
      }
      return blocks.join('\n');
    }

    /**
     * Ask the panel to put a quote into the composer.
     *
     * The composer's actions are a session-scoped slot prop, and the floating bar lives at
     * root scope where they do not exist — so the bar asks the panel, which does receive
     * them, and the panel answers by token.
     *
     * The panel is a **lazily mounted** tab, though. Until it has been opened once there is
     * nobody on the other end of that event, and treating that as "no composer exists" was
     * wrong twice over: it told the user the quote had been copied to the clipboard when
     * nothing had been written (the write sat 600 ms past the click, outside the user
     * gesture the clipboard API requires), and it left the passage nowhere at all. The
     * panel's absence does not mean "give up", it means "mount it": ask for the panel to
     * open, wait until one actually answers a ping, and only then hand over the quote.
     *
     * @param wake - opens the panel; returns a reason string, or `''` when it worked.
     * @returns the panel's outcome, or `{ ok: false, reason, message }`.
     */
    async function requestQuote(anchor, text, origin, alsoPin, tag, wake) {
      return sendQuoteRequest(
        { sessionId: anchor?.sessionId ?? '', anchor, text, origin, alsoPin: alsoPin === true, tag },
        wake,
      );
    }

    /**
     * Put several already-formatted quote blocks into one conversation's composer.
     *
     * Used by the batch quote dialog. `sessionId` is the conversation whose composer is
     * on screen (the panel's own Session), not each passage's origin: the origins travel
     * inside the text, while the insertion target must be the editor the user sees.
     */
    async function requestQuoteMarkdown(markdown, sessionId, wake) {
      return sendQuoteRequest({ sessionId: typeof sessionId === 'string' ? sessionId : '', markdown }, wake);
    }

    /**
     * Shared transport for one quote gesture.
     *
     * `payload` is what the panel reads: `{ sessionId, anchor, text, origin, alsoPin, tag }`
     * or `{ sessionId, markdown }`. `sessionId` names the composer's conversation — the
     * panel only answers when it is the one on screen, so a quote can never land in a
     * hidden editor.
     *
     * @param wake - opens the panel; returns a reason string, or `''` when it worked.
     * @returns the panel's outcome, or `{ ok: false, reason, message }`.
     */
    async function sendQuoteRequest(payload, wake) {
      const wanted = typeof payload?.sessionId === 'string' ? payload.sessionId : '';
      // One id for the whole gesture. An attempt can time out *after* a panel has already
      // inserted — the answer only arrives late — so the retry has to be recognisable as the
      // same request, or the passage is pasted twice.
      const requestId = `r-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
      // No wake-up on the first attempt: a panel that is already mounted answers in the
      // same tick, and opening a sidebar the user did not ask for would be a visible change
      // for no reason.
      const first = await attemptQuote(payload, 400, requestId, wanted);
      // `session-mismatch` means a panel is mounted but sitting on another conversation. It
      // must not insert there (the editor is not on screen and the quote would land in a
      // hidden editor), and opening the tab is exactly what lets a kept-mounted panel follow
      // the Session that is visible — so it is retried like a missing panel.
      if (first.reason !== 'no-panel' && first.reason !== 'session-mismatch') return first;
      const problem = typeof wake === 'function' ? wake() : '没有打开右侧栏的入口';
      if (problem !== '') return { ok: false, reason: 'no-panel', message: problem };
      // React needs a frame or two after `openTab` before the panel's listener exists, so
      // ping until it answers rather than sleeping for a guessed duration.
      await waitForPanel(1500, wanted);
      return attemptQuote(payload, 1500, requestId, wanted);
    }

    /**
     * One `quote-req` round trip.
     *
     * Resolves `{ reason: 'no-panel' }` when nobody answers. A refusal from a panel that is
     * showing another Session does **not** settle the attempt: several panels can be mounted
     * at once (a kept-mounted tab per Session), and letting the stale one win the race is how
     * a quote that was in fact inserted still reported 「还停在另一个会话上」. The refusal is
     * remembered so the final message can still explain that case.
     */
    function attemptQuote(payload, timeoutMs, requestId, wanted) {
      return new Promise((resolve) => {
        const token = `q-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
        let settled = false;
        let refusal = null;
        const finish = (outcome) => {
          if (settled) return;
          settled = true;
          window.clearTimeout(timer);
          PINS_EVENTS.removeEventListener('quote-done', onDone);
          resolve(outcome);
        };
        const onDone = (event) => {
          const detail = event.detail ?? {};
          if (detail.token !== token) return;
          const from = typeof detail.sessionId === 'string' ? detail.sessionId : '';
          if (from !== '' && wanted !== '' && from !== wanted) {
            refusal = detail;
            return;
          }
          finish(detail);
        };
        const timer = window.setTimeout(
          () => finish(refusal ?? { ok: false, reason: 'no-panel' }),
          timeoutMs,
        );
        PINS_EVENTS.addEventListener('quote-done', onDone);
        PINS_EVENTS.dispatchEvent(
          new CustomEvent('quote-req', {
            detail: { token, requestId, ...(payload ?? {}), sessionId: wanted },
          }),
        );
      });
    }

    /**
     * Resolve once a mounted panel answers a ping, or after `timeoutMs`.
     *
     * A ping carries no quote, so a late answer cannot insert anything twice. Re-sending the
     * *quote* as the retry would: two mounted panels, or one that answers on both attempts,
     * would paste the passage twice — which is why readiness is probed with something inert.
     */
    function waitForPanel(timeoutMs, sessionId) {
      return new Promise((resolve) => {
        let settled = false;
        const finish = () => {
          if (settled) return;
          settled = true;
          window.clearTimeout(timer);
          window.clearInterval(poll);
          PINS_EVENTS.removeEventListener('panel-ready', onReady);
          resolve();
        };
        // A panel from another Session cannot serve this request: it would write into an
        // editor that is not on screen and file the pin under the wrong conversation. Only a
        // matching answer ends the wait; a panel that reports no Session still counts.
        const onReady = (event) => {
          const ready = event?.detail?.sessionId;
          if (typeof ready === 'string' && ready !== '' && ready !== sessionId) return;
          finish();
        };
        const timer = window.setTimeout(finish, timeoutMs);
        PINS_EVENTS.addEventListener('panel-ready', onReady);
        const ping = () => {
          if (!settled) PINS_EVENTS.dispatchEvent(new Event('panel-ping'));
        };
        const poll = window.setInterval(ping, 60);
        ping();
      });
    }

    //#endregion

    //#region reference chips in the composer

    /**
     * The pinned passages, offered inside the composer's own `@` menu.
     *
     * A chip is a pointer: the editor keeps `ref`, and the submit attempt asks the owning
     * source to turn that pointer into the text the model reads. That is the one place
     * this plugin is allowed to decide what the model sees, so the decision is made once
     * and every projection is derived from it.
     *
     * Why the passage itself rides inside `ref` instead of naming a pin id:
     *
     * - Resolution cannot fail. A codec that rejects makes the submit attempt refuse the
     *   whole message and restore the draft; a codec with nothing to look up cannot
     *   reject. Deleting the pinned passage after inserting the chip therefore changes
     *   nothing about the message, and no message is ever blocked by this plugin.
     * - The passage survives a reload. The composer's persisted draft is the clipboard
     *   projection, so a reloaded chip comes back as plain text; with `clipboardText` set
     *   to the same string the codec produces, that degradation is byte-identical to the
     *   expansion and the user cannot tell the difference.
     *
     * The cost is an honest one: the reference is as long as the passage. It lives in the
     * editor's node, is never persisted, and is never shown.
     */
    const PIN_SOURCE_NAME = 'pins';
    /** The `ref` prefix, and the guard that keeps another source's references out. */
    const CHIP_REF_PREFIX = 'pins:';
    /** The level-two scope. Typed after `@`, everything past the prefix filters. */
    const CHIP_SCOPE = '固定片段';
    const CHIP_SCOPE_PREFIX = `${CHIP_SCOPE}/`;
    /** Replacing the whole trigger token with this reopens the menu one level in. */
    const CHIP_SCOPE_TOKEN = `@${CHIP_SCOPE_PREFIX}`;
    /** Summaries get their own scope in the same @ menu; ids are prefixed so the picker can
     *  tell the two kinds apart without relying on any field the Host does not pass through. */
    const SUMMARY_SCOPE = '总结';
    const SUMMARY_SCOPE_PREFIX = `${SUMMARY_SCOPE}/`;
    const CHIP_SUMMARY_TOKEN = `@${SUMMARY_SCOPE_PREFIX}`;
    const CHIP_SUMMARY_ROOT_VALUE = 'summary-root';
    const SUMMARY_VALUE_PREFIX = 'summary:';
    /** The level-one row's opaque payload: a constant, so it cannot collide with an id. */
    const CHIP_ROOT_VALUE = 'root';
    /**
     * Level one has a second payload: this conversation holds nothing yet.
     *
     * It used to return no candidates at all in that case, which made "you have not pinned
     * anything here" and "the plugin is broken" look exactly the same from the composer —
     * a row that is simply absent, with nothing anywhere saying why. That ambiguity has now
     * cost one bug report, so the row stays and says so instead.
     */
    const CHIP_EMPTY_VALUE = 'empty';
    /** Session id whose empty result was already reported, so the log cannot spam per keystroke. */
    let chipEmptyLogged = null;

    /**
     * A reference payload: the pin id on the first line, the finished passage below it.
     *
     * The id is only there for click-to-reveal; the passage is the payload. Splitting on
     * one newline keeps the whole thing readable in a debugger, which a base64 envelope
     * would not be.
     */
    function encodeChipRef(pinId, text) {
      return `${CHIP_REF_PREFIX}${pinId}\n${text}`;
    }

    /** @returns `{ pinId, text }`, or null when the reference is not one of ours. */
    function decodeChipRef(ref) {
      if (typeof ref !== 'string' || !ref.startsWith(CHIP_REF_PREFIX)) return null;
      const body = ref.slice(CHIP_REF_PREFIX.length);
      const at = body.indexOf('\n');
      if (at <= 0) return null;
      return { pinId: body.slice(0, at), text: body.slice(at + 1) };
    }

    /** A one-line handle for a passage: the menu row and the chip label both use it. */
    function chipShort(pin) {
      const source = pin?.anchor?.rawQuote ?? pin?.text ?? '';
      const first = String(source)
        .split('\n')
        .find((line) => line.trim() !== '');
      const flat = (first ?? '').trim().replace(/\s+/g, ' ');
      if (flat === '') return '（空白片段）';
      return flat.length > 14 ? `${flat.slice(0, 14)}…` : flat;
    }

    /** Where a chip's passage came from, in the same words the 引用 button uses. */
    function chipRowMeta(pin) {
      const tags = Array.isArray(pin?.tags) ? pin.tags : [];
      const bits = [];
      // Two tags, then a count. One passage here carries thirteen, and listing them all
      // turned the right-aligned column into a single smear that shoved the row's own name
      // out of the way. The count keeps the fact that more exist without spending the row.
      for (const tag of tags.slice(0, 2)) bits.push(`#${tag}`);
      if (tags.length > 2) bits.push(`+${tags.length - 2}`);
      if (pin?.anchor?.turn) bits.push(`第 ${pin.anchor.turn} 轮`);
      bits.push(sourceLabel(pin));
      return bits.join(' · ');
    }

    /**
     * The level-two rows one query selects, in the panel's own sort order.
     *
     * Shared by the candidate list and the header so the count in the crumb and the rows
     * below it can never disagree about what matched.
     */
    function chipMatches(pins, needle) {
      if (needle === '') return pins;
      return pins.filter((pin) => matchesQuery(pin, needle) || matchesText(chipShort(pin), needle));
    }

    /** The text a chip stands for: identical to the codec's answer and the clipboard form. */
    function chipText(pin, title) {
      return buildQuote(pin?.anchor?.rawQuote ?? pin?.text ?? '', pinOrigin(pin, title));
    }

    /**
     * The `@` trigger source.
     *
     * Two levels, both reached by an ordinary pick:
     *
     * 1. one row naming the scope. Picking it replaces the token with the scope prefix,
     *    and the trailing slash reopens the menu one level in.
     * 2. the passages of this conversation, filtered by whatever is typed after the
     *    prefix — the live query *is* the search box, so this needs no UI of its own.
     *
     * A settling pick rather than `drill: true` is deliberate. A drill row renders the
     * pipeline's own chevron and its own localized hint ("进入目录"), which describes a
     * directory descent and not this; worse, a row without the flag descends on a plain
     * mouse click, on Tab and on Enter alike, which is what a user reaching for a passage
     * actually tries first.
     *
     * @param deps - `titleOf(sessionId)` and `openPanel()`, both owned by `apply`.
     */
    /**
     * The rows the `@` menu offers for one query: level one, or level two under the scope prefix.
     *
     * A plain function rather than a method on the source object, so `candidates` can wrap it:
     * a source whose `candidates` rejects loses its whole group inside the pipeline, and that
     * failure has to be reportable somewhere the user can see it.
     */
    function chipRows(session, req) {
      const raw = session?.sessionId;
      const sessionId = raw === undefined || raw === null ? '' : String(raw);
      if (sessionId === '') return [];
      const pins = store.list(sessionId);
      const query = String(req?.query ?? '');

      // Level two. The prefix decides, never the drill flag: typing the scope by hand has to
      // land in exactly the same place as descending into it.
      if (query.startsWith(SUMMARY_SCOPE_PREFIX)) {
        const needle = query.slice(SUMMARY_SCOPE_PREFIX.length);
        return summaryStore
          .items()
          .slice()
          .sort((left, right) => right.createdAt - left.createdAt)
          .filter((item) => needle === '' || matchesText(item.title, needle) || matchesText(item.body.slice(0, 200), needle))
          .slice(0, 50)
          .map((item) => ({
            name: item.title,
            description: `${(item.sources ?? []).length} 条来源 · ${new Date(item.createdAt).toLocaleDateString('zh-CN')}`,
            value: `${SUMMARY_VALUE_PREFIX}${item.id}`,
          }));
      }
      if (query.startsWith(CHIP_SCOPE_PREFIX)) {
        const needle = query.slice(CHIP_SCOPE_PREFIX.length);
        return chipMatches(pins, needle).map((pin) => {
          const meta = chipRowMeta(pin);
          return {
            name: chipShort(pin),
            ...(meta === '' ? {} : { description: meta }),
            value: String(pin.id),
            // No `section`: the crumb above already names this scope and carries the count,
            // and a section heading said the same two words a second time.
          };
        });
      }

      // Level one. Nothing pinned here yet: the row stays and says so — and reports the
      // facts once, because "the menu has no row" and "this conversation has no passages"
      // are indistinguishable from the outside, which is exactly how this got chased as a
      // registration bug for two rounds.
      if (pins.length === 0) {
        if (chipEmptyLogged !== sessionId) {
          chipEmptyLogged = sessionId;
          console.warn('[dsh-pins] @ 菜单：这个会话里查不到固定片段', {
            sessionId,
            storedSessions: store.sessions().map(([id, entry]) => `${id}(${entry?.pins?.length ?? 0} 条)`),
            stateKeyBytes: (() => {
              try {
                return (globalThis.localStorage?.getItem(STATE_KEY) ?? '').length;
              } catch (error) {
                return `读不到 localStorage：${String(error?.message ?? error)}`;
              }
            })(),
          });
        }
        // The pinyin forms matter here too: an IME sends `g`, `gu`, `gud` before 固定.
        const wanted = [CHIP_SCOPE, '固定', 'guding'];
        if (query !== '' && !wanted.some((key) => matchesText(key, query))) return [];
        const elsewhere = pinsElsewhere(sessionId);
        const summaryRow = summaryMenuRow(query);
        return [
          {
            name: CHIP_SCOPE,
            // Say where the passages actually are. "This conversation has none" is a dead
            // end unless it also says that the other conversations have six.
            description: elsewhere > 0 ? `本对话还没有 · 别处 ${elsewhere} 条` : '本对话还没有',
            value: CHIP_EMPTY_VALUE,
          },
          ...(summaryRow ? [summaryRow] : []),
        ];
      }
      // The pinyin forms are here because of how Chinese input actually arrives: an IME sends
      // `g`, `gu`, `gud`… before it sends 固定, and every one of those intermediate states used
      // to filter this row away — so the row blinked out mid-word and came back later, which
      // reads as a broken menu rather than as a search miss.
      const searchable = [CHIP_SCOPE, '固定', '引用', PIN_SOURCE_NAME, 'guding', 'pian', 'duan', 'quote'];
      if (query !== '' && !searchable.some((key) => matchesText(key, query))) return [];
      const summaryRow = summaryMenuRow(query);
      return [
        {
          name: CHIP_SCOPE,
          description: `${pins.length} 条`,
          value: CHIP_ROOT_VALUE,
        },
        ...(summaryRow ? [summaryRow] : []),
      ];
    }

    /** The 「总结」 entry row, shown when the query names that scope (or is empty). */
    function summaryMenuRow(query) {
      const wanted = [SUMMARY_SCOPE, '总结', 'summary', 'zongjie'];
      if (query !== '' && !wanted.some((key) => matchesText(key, query))) return null;
      return {
        name: SUMMARY_SCOPE,
        description: `${summaryStore.items().length} 条`,
        value: CHIP_SUMMARY_ROOT_VALUE,
      };
    }

    /** How many passages the **other** conversations hold, for the empty state's signpost. */
    function pinsElsewhere(sessionId) {
      const self = String(sessionId ?? '');
      let total = 0;
      for (const [id, entry] of store.sessions()) {
        if (String(id) === self) continue;
        total += entry?.pins?.length ?? 0;
      }
      return total;
    }

    function createPinsTriggerSource(deps) {
      const sessionIdOf = (session) => {
        const id = session?.sessionId;
        return id === undefined || id === null ? '' : String(id);
      };

      return {
        trigger: '@',
        name: PIN_SOURCE_NAME,
        // First in the menu. It sat at the bottom first, on the theory that a plugin should
        // not take the top slot — and the user who asked for the feature could not find it.
        // A row the person who wanted it cannot find has already lost that argument.
        //
        // The cost, stated rather than discovered: the pipeline highlights the first ready
        // group's first row, so a fresh `@` has this row highlighted and Enter descends into
        // the passages instead of picking the first recent file. The row only exists while
        // the query is empty or names this scope, so any other query removes it and file and
        // Session search behave exactly as before.
        order: -5,
        // The group title is the source name run through the pipeline's own dictionary,
        // and a borrowed key would either miss or translate as something else. A section
        // heading owned by this source says the same thing in its own words.
        showGroupTitle: false,

        /**
         * The candidate list, with its own failure made visible.
         *
         * The pipeline drops a source's whole group when `candidates` rejects, and the only
         * trace is a console.error inside another plugin. From the composer that reads as the
         * row appearing and then vanishing for no reason — the exact shape of a bug report
         * that says "it flashed and disappeared". Reporting it to this plugin's own panel
         * means the missing row always has a stated reason somewhere the user is looking.
         */
        async candidates(session, req) {
          try {
            const rows = chipRows(session, req);
            // Self-healing: one transient failure must not leave a standing red line behind,
            // or the warning turns into furniture and stops being read. (A registration
            // failure can never be cleared from here — without a registration there are no
            // candidate calls at all.)
            if (chipSourceStatus.state === 'failed') {
              chipSourceStatus.state = 'ready';
              chipSourceStatus.detail = '';
              PINS_EVENTS.dispatchEvent(new Event('status'));
            }
            return rows;
          } catch (error) {
            console.error('[dsh-pins] 列出固定片段时出错', error);
            chipSourceStatus.state = 'failed';
            chipSourceStatus.detail = `列出固定片段时出错：${String(error?.message ?? error)}`;
            PINS_EVENTS.dispatchEvent(new Event('status'));
            return [];
          }
        },

        /**
         * The level-two crumb: where you are, how much is here, and the way back out.
         *
         * It replaced the section heading rather than sitting next to it — the two said
         * 「固定片段」 one above the other, which is a title, not information. Picking it
         * replaces the token with a bare `@` and the menu reopens at level one.
         */
        header(session, req) {
          const query = String(req?.query ?? '');
          if (query.startsWith(SUMMARY_SCOPE_PREFIX)) {
            const needle = query.slice(SUMMARY_SCOPE_PREFIX.length);
            const items = summaryStore.items();
            const hits = items.filter((item) => needle === '' || matchesText(item.title, needle)).length;
            return [{ label: needle === '' ? `${SUMMARY_SCOPE} · ${items.length} 条` : `${SUMMARY_SCOPE} · ${items.length} 条 · 命中 ${hits}`, value: CHIP_SUMMARY_ROOT_VALUE }];
          }
          if (!query.startsWith(CHIP_SCOPE_PREFIX)) return undefined;
          const sessionId = sessionIdOf(session);
          const pins = sessionId === '' ? [] : store.list(sessionId);
          const needle = query.slice(CHIP_SCOPE_PREFIX.length);
          const hits = chipMatches(pins, needle).length;
          const label =
            hits === pins.length
              ? `${CHIP_SCOPE} · ${pins.length} 条`
              : `${CHIP_SCOPE} · ${pins.length} 条 · 命中 ${hits}`;
          return [{ label, value: CHIP_ROOT_VALUE }];
        },

        onPick(pick) {
          const action = pick?.action ?? 'pick';
          const value = String(pick?.candidate?.value ?? '');

          // A crumb pick is the pipeline's only drill: leave the scope, keep the trigger.
          if (action === 'drill') return { text: '@', continue: true };
          if (value === CHIP_SUMMARY_ROOT_VALUE) return { text: CHIP_SUMMARY_TOKEN, continue: true };
          if (value.startsWith(SUMMARY_VALUE_PREFIX)) {
            const item = summaryStore.get(value.slice(SUMMARY_VALUE_PREFIX.length));
            if (!item) {
              announce('这条总结已经不在库里了', 'error');
              return undefined;
            }
            const quote = buildSummaryQuote(item);
            // Plain text, not a chip: chip refs resolve against the pin store by id, and a
            // summary id would not resolve there. The quote embeds its content, so nothing
            // rots — the chip affordance is the only thing given up.
            return { text: buildQuote(quote.text, quote.origin) };
          }
          // Level one with nothing pinned: open the panel and say what to do, rather than
          // descending into an empty list (which would close the menu and teach nothing).
          if (value === CHIP_EMPTY_VALUE) {
            const problem = deps.openPanel();
            // The **floating** notice, not the panel's. The panel may be mounting right now,
            // and a notice dispatched in the same tick as `openTab` is heard by nobody — the
            // click then looks like it did nothing at all, which is what happened. This
            // surface is a permanently mounted root-scope entry, so it cannot be missed.
            const elsewhere = pinsElsewhere(sessionIdOf(pick?.session));
            announceHere(
              problem !== ''
                ? `打不开固定片段面板：${problem}`
                : elsewhere > 0
                  ? `这个对话还没有固定片段；你在别的对话里固定过 ${elsewhere} 条，右栏切到「全部」就能看到。`
                  : '这个对话还没有固定过内容：划选一段文字，点浮条上的「固定」就会出现在这里。',
                // the two empty states are explanations; the first line is a failure
                problem !== '' ? 'error' : 'info',
            );
            return undefined;
          }
          // Level one: descend in place. `continue` is a passenger here — the reopened
          // menu is the pipeline re-tracking the settled caret — but it states the intent.
          if (value === CHIP_ROOT_VALUE || value === '') return { text: CHIP_SCOPE_TOKEN, continue: true };

          const sessionId = sessionIdOf(pick?.session);
          const pin = sessionId === '' ? undefined : store.get(sessionId, value);
          if (!pin) {
            announce('这条固定片段已经不在列表里了', 'error');
            return undefined;
          }
          const text = chipText(pin, deps.titleOf(sessionId));
          return {
            insert: {
              source: PIN_SOURCE_NAME,
              ref: encodeChipRef(String(pin.id), text),
              label: `固定 · ${chipShort(pin)}`,
              // The same string the codec answers with, so the plain text a reloaded draft
              // degrades to says exactly what the chip would have said.
              clipboardText: text,
            },
          };
        },

        /**
         * Neither projection can fail.
         *
         * A rejecting codec makes the submit attempt refuse the message and restore the
         * draft, and this plugin has no business blocking a send: the passage was copied
         * into the reference when the chip was created, so there is nothing left to look
         * up and nothing left to go wrong. An unreadable reference is answered with its own
         * text rather than an exception, which keeps the "never blocks a send" promise even
         * if the payload format ever changes under it.
         */
        codec: {
          clipboardText: (ref) => decodeChipRef(ref)?.text ?? '',
          serialize: (ref) => {
            const parsed = decodeChipRef(ref);
            if (parsed) return Promise.resolve(parsed.text);
            console.warn('[dsh-pins] 引用芯片的载荷读不出来，按原样送出', ref);
            return Promise.resolve(String(ref ?? ''));
          },
        },

        /**
         * Clicking a chip asks for the passage it was made from.
         *
         * This is the gesture that opens an `@file` chip's preview, so it opens the panel
         * and pulses that one card. A passage the user has since deleted is not an error
         * worth a dialog: the message still carries its text, and saying so is the whole
         * answer.
         */
        openReference(session, reference) {
          const parsed = decodeChipRef(reference?.ref);
          if (!parsed) return false;
          const problem = deps.openPanel();
          if (problem !== '') {
            announceHere(`打不开固定片段面板：${problem}`, 'error');
            return true;
          }
          const sessionId = sessionIdOf(session);
          if (!store.get(sessionId, parsed.pinId)) {
            // Floating again: the same tick as `openTab` is too early for the panel's notice.
            announceHere('这条固定片段已被删除；引用内容还在输入框里，照常可以发送');
            return true;
          }
          PINS_EVENTS.dispatchEvent(new CustomEvent('chip-reveal', { detail: { pinId: parsed.pinId } }));
          return true;
        },
      };
    }

    //#endregion

    //#region sidebar panel

    /**
     * One pinned passage.
     *
     * Three states, and which click does what depends on them:
     *
     * - `idle` (three lines): clicking anywhere jumps back to the source, which keeps
     *   the muscle memory of the previous version.
     * - `preview` (expanded, scrollable): clicking toggles the tag editor, because
     *   inside an expanded card the useful next action is editing rather than leaving.
     * - `manage` (editor visible): sticky — moving the pointer away must not take the
     *   input out from under the user, so only leaving the card or pressing Esc ends it.
     *
     * The expanded body keeps a right gutter that belongs to the card rather than to
     * the inner scroller, so the wheel still scrolls the list when the pointer is over
     * that strip. `padding` would not do this: padding belongs to the scroller, so the
     * wheel would keep scrolling the text.
     */
    //#region summary UI (selection, list, modal)

    /**
     * The multi-select state shared by the list views, the batch actions and the summary flow.
     *
     * Module-level on purpose: the panel is unmounted whenever the right column closes or a
     * view is swapped, and a selection that dies with the component would break the one rule
     * selection has — "it stays selected until you cancel".
     */
    const selectionState = { active: false, ids: new Set() };
    const selectionListeners = new Set();

    function selectionActive() {
      return selectionState.active;
    }

    function selectedIds() {
      return selectionState.ids;
    }

    function isSelectedId(id) {
      return selectionState.ids.has(id);
    }

    function setSelectionActive(on) {
      selectionState.active = on === true;
      if (!selectionState.active) selectionState.ids.clear();
      for (const listener of selectionListeners) listener();
    }

    function toggleSelectedId(id) {
      if (selectionState.ids.has(id)) selectionState.ids.delete(id);
      else selectionState.ids.add(id);
      for (const listener of selectionListeners) listener();
    }

    /**
     * Tick or untick many pins in one notification.
     *
     * "Select all in this conversation" is one gesture. Calling `toggleSelectedId` in a
     * loop would notify (and repaint the wall) once per pin, and selecting also enters
     * selection mode, so a group's checkbox is a one-click way into selecting.
     *
     * @param ids - pin ids to tick or untick.
     * @param on - true selects these pins; false clears just these.
     */
    function setSelectedIds(ids, on) {
      const list = Array.isArray(ids) ? ids : [];
      const before = selectionState.active;
      if (on === true) selectionState.active = true;
      let changed = selectionState.active !== before;
      for (const id of list) {
        if (on === true) {
          if (!selectionState.ids.has(id)) {
            selectionState.ids.add(id);
            changed = true;
          }
        } else if (selectionState.ids.delete(id)) {
          changed = true;
        }
      }
      if (changed) for (const listener of selectionListeners) listener();
    }

    /**
     * Drop ids that no longer exist after a batch unpin.
     *
     * Leaving them in the Set would be invisible (the count reads live pins), but the
     * next select-all comparison would still see them as selected and a later pin
     * reusing an id would come back already ticked.
     */
    function forgetSelectedIds(ids) {
      let changed = false;
      for (const id of ids ?? []) {
        if (selectionState.ids.delete(id)) changed = true;
      }
      if (changed) for (const listener of selectionListeners) listener();
    }

    function subscribeSelection(listener) {
      selectionListeners.add(listener);
      return () => selectionListeners.delete(listener);
    }

    /**
     * The selected ids that still exist, with their Session and record. Deleted pins drop out.
     *
     * Order follows the Set's insertion order — the order the user ticked them, or the
     * order the view's "select all" visited the cards. Batch quote inserts in that same
     * order, so what the confirmation listed is what lands in the composer.
     */
    function selectedPinEntries() {
      const ids = selectionState.ids;
      const found = [];
      if (ids.size === 0) return found;
      const byId = new Map();
      for (const [sessionId, entry] of store.sessions()) {
        for (const pin of entry?.pins ?? []) {
          if (ids.has(pin.id) && !byId.has(pin.id)) byId.set(pin.id, { sessionId, entry, pin });
        }
      }
      for (const id of ids) {
        const row = byId.get(id);
        if (row) found.push(row);
      }
      return found;
    }

    /** The summary modal's current content: `{kind:'view', id}` or `{kind:'paste', prompt, sources}`. */
    const summaryUiState = { current: null };
    const summaryUiListeners = new Set();

    function openSummaryModal(next) {
      summaryUiState.current = next ?? null;
      for (const listener of summaryUiListeners) listener();
    }

    function closeSummaryModal() {
      summaryUiState.current = null;
      for (const listener of summaryUiListeners) listener();
    }

    function subscribeSummaryUi(listener) {
      summaryUiListeners.add(listener);
      return () => summaryUiListeners.delete(listener);
    }

    /**
     * The batch action dialog's snapshot, or null.
     *
     * The panel opens it with a **frozen** list of the selected pins; the dialog executes
     * exactly that list. The selection lives at module level and can change while the
     * modal is up (a second panel, a pin removed elsewhere), and a confirmation that
     * describes something other than what it then does is worse than no confirmation.
     */
    const batchDialogState = { current: null };
    const batchDialogListeners = new Set();

    function openBatchDialog(next) {
      batchDialogState.current = next ?? null;
      for (const listener of batchDialogListeners) listener();
    }

    function closeBatchDialog() {
      batchDialogState.current = null;
      for (const listener of batchDialogListeners) listener();
    }

    function subscribeBatchDialog(listener) {
      batchDialogListeners.add(listener);
      return () => batchDialogListeners.delete(listener);
    }

    /** Send one prompt per run; a second click while one is running is refused, not queued. */
    const SUMMARY_PROMPT_BUDGET = 24000;
    const summaryTaskState = { items: [] };
    const summaryTaskListeners = new Set();

    function notifySummaryTasks() {
      for (const listener of summaryTaskListeners) listener();
    }

    function subscribeSummaryTasks(listener) {
      summaryTaskListeners.add(listener);
      return () => summaryTaskListeners.delete(listener);
    }

    function runningSummaryTask() {
      return summaryTaskState.items.find((task) => task.status === 'running') ?? null;
    }

    /**
     * Run one generation in the background.
     *
     * The state lives here, not in a component: switching views or closing the panel must not
     * lose a request that already costs money. Cancel is an AbortController, so it actually
     * stops the call instead of only hiding it.
     */
    function startSummaryTask(sources, prompt, modelId, replaceId) {
      if (runningSummaryTask()) {
        announce('已经有一条总结在生成中，先等它结束或取消它', 'error');
        return null;
      }
      const modelState = readModelsState();
      // An explicitly requested model that no longer exists must not fall back to the default:
      // a retry would then run on a different model than the one that failed, and the summary
      // would record the wrong one as its origin.
      const asked = typeof modelId === 'string' ? modelId : '';
      const model = asked !== ''
        ? modelState.items.find((item) => item.id === asked) ?? null
        : modelState.items.find((item) => item.id === modelState.selectedId) ?? null;
      if (!model) {
        announce(
          asked !== ''
            ? '这条总结原本用的模型已经被删掉了：先去设置里重新配一个，或者从片段重新生成'
            : '还没有配置模型：去设置 › 模型管理里加一个',
          'error',
        );
        return null;
      }
      const modelKey = apiKeyFor(model.id);
      if (model.endpoint === '' || model.model === '' || modelKey === '') {
        announce(`模型「${model.name}」还没配全（地址 / 请求模型 / key）`, 'error');
        return null;
      }
      const config = { ...model, rememberKey: model.remember };
      if (String(prompt).length > SUMMARY_PROMPT_BUDGET) {
        announce(`所选片段约 ${String(prompt).length} 字，超过 ${SUMMARY_PROMPT_BUDGET} 字上限：少选几条再试`, 'error');
        return null;
      }
      const task = {
        id: newId(),
        status: 'running',
        startedAt: Date.now(),
        sources,
        prompt,
        // Kept on the task so a retry can rerun the exact same model and, for a regenerate,
        // replace the same record instead of appending a second summary.
        modelId: model.id,
        replaceId: replaceId ?? null,
        text: '',
        lastNotify: 0,
        error: '',
        controller: new AbortController(),
      };
      summaryTaskState.items = [task, ...summaryTaskState.items];
      notifySummaryTasks();
      void (async () => {
        try {
          const reply = await streamSummary(config, modelKey, prompt, task.controller.signal, (delta) => {
            task.text += delta;
            const now = Date.now();
            // Repaint at most ~16 times a second: every token would re-render the whole modal.
            if (now - task.lastNotify > 60) {
              task.lastNotify = now;
              notifySummaryTasks();
            }
          });
          summaryTaskState.items = summaryTaskState.items.filter((item) => item.id !== task.id);
          notifySummaryTasks();
          // The first line is the title the prompt asks for; keeping it in the body would
          // draw it twice once the modal's own title sits above it.
          const parsed = splitSummaryReply(reply);
          const body = parsed.body;
          const title = parsed.title || suggestSummaryTitle(body);
          const existing = replaceId ? summaryStore.get(replaceId) : null;
          const saved = replaceId && existing
            ? summaryStore.update(replaceId, {
                title,
                body,
                model: config.model,
                modelId: config.id ?? existing.modelId,
                sources: sources.length > 0 ? sources : existing.sources,
              })
            : summaryStore.add({
                id: newId(),
                title,
                body,
                createdAt: Date.now(),
                model: config.model,
                modelId: config.id ?? '',
                draft: true,
                sources,
              });
          if (saved) {
            openSummaryModal({ kind: 'view', id: saved.id });
            announce(existing ? '已按新内容重新生成' : '总结已生成（草稿）：看完点「保存」', 'info');
          } else {
            announce('总结生成了，但保存失败：存储写不进去', 'error');
          }
        } catch (error) {
          if (error?.name === 'AbortError' || task.controller.signal.aborted) {
            summaryTaskState.items = summaryTaskState.items.filter((item) => item.id !== task.id);
          } else {
            console.error('[dsh-pins] 总结生成失败', error);
            task.status = 'error';
            task.error =
              error?.message === 'Failed to fetch'
                ? '连不上：可能是网络问题，或被浏览器的 CORS 拦住了。先用「复制提示词」也能正常使用。'
                : String(error?.message ?? error);
          }
          notifySummaryTasks();
        }
      })();
      return task;
    }

    function cancelSummaryTask(id) {
      const task = summaryTaskState.items.find((item) => item.id === id);
      if (task) task.controller.abort();
    }

    function dismissSummaryTask(id) {
      summaryTaskState.items = summaryTaskState.items.filter((item) => item.id !== id);
      notifySummaryTasks();
    }

    function retrySummaryTask(id) {
      const task = summaryTaskState.items.find((item) => item.id === id);
      if (!task) return null;
      // Start the replacement first: when it cannot even begin (model deleted, prompt over
      // budget, another task running), the failed task must stay on screen with its reason and
      // its retry button — dismissing first is how that card vanished for good.
      const started = startSummaryTask(task.sources, task.prompt, task.modelId, task.replaceId);
      if (started) dismissSummaryTask(id);
      return started;
    }

    /** Inline spans for one line of Markdown; React text nodes escape everything else. */
    function renderInline(text, keyPrefix) {
      const pattern = /(\*\*[^*]+\*\*|\*[^*]+\*|`[^`]+`|\[[^\]]+\]\([^)]+\))/g;
      const nodes = [];
      let last = 0;
      let index = 0;
      let match;
      while ((match = pattern.exec(text)) !== null) {
        if (match.index > last) nodes.push(text.slice(last, match.index));
        const token = match[0];
        const key = `${keyPrefix}-i${index++}`;
        if (token.startsWith('**')) nodes.push(h('b', { key }, token.slice(2, -2)));
        else if (token.startsWith('`')) nodes.push(h('code', { key }, token.slice(1, -1)));
        else if (token.startsWith('[')) {
          const link = /^\[([^\]]+)\]\(([^)]+)\)$/.exec(token);
          if (link && /^https?:\/\//i.test(link[2])) nodes.push(h('a', { key, href: link[2], target: '_blank', rel: 'noreferrer noopener' }, link[1]));
          else nodes.push(token);
        } else nodes.push(h('i', { key }, token.slice(1, -1)));
        last = match.index + token.length;
      }
      if (last < text.length) nodes.push(text.slice(last));
      return nodes;
    }

    /**
     * A deliberately small Markdown renderer for summary bodies.
     *
     * React text nodes escape by construction, so no sanitizer is needed and `innerHTML` is
     * never used. Supported: headings, fenced code, lists, blockquotes, hr, bold/italic/code/
     * links. Anything else stays literal — rendering it literally is acceptable; rendering it
     * unsafely is not. Links are limited to http(s) and open in a new tab.
     */
    function renderMarkdown(source) {
      // Normalize CR and CRLF first: a body pasted from Windows carries \r, and `.` never
      // matches it — the list tests below match such a line once and then fail on the stricter
      // pattern, which used to spin forever on the same line.
      const lines = String(source ?? '').replace(/\r\n?/g, '\n').split('\n');
      const blocks = [];
      const paragraph = [];
      let index = 0;
      let id = 0;
      const flush = () => {
        if (paragraph.length === 0) return;
        blocks.push(h('p', { key: `md-p${id++}` }, renderInline(paragraph.join(' '), `md-p${id}`)));
        paragraph.length = 0;
      };
      /** Split one table row on unescaped pipes; `\\|` keeps a literal pipe inside the cell. */
      const tableCells = (row) => {
        let text = String(row ?? '').trim();
        if (text.startsWith('|')) text = text.slice(1);
        if (text.endsWith('|') && !text.endsWith('\\|')) text = text.slice(0, -1);
        const cells = [];
        let current = '';
        for (let i = 0; i < text.length; i += 1) {
          if (text[i] === '\\' && text[i + 1] === '|') {
            current += '|';
            i += 1;
            continue;
          }
          if (text[i] === '|') {
            cells.push(current.trim());
            current = '';
            continue;
          }
          current += text[i];
        }
        cells.push(current.trim());
        return cells;
      };
      /** A separator row is dashes (optionally with alignment colons), one cell per column. */
      const isTableSeparator = (row) => {
        const cells = tableCells(row);
        return cells.length > 0 && cells.every((cell) => /^:?-+:?$/.test(cell));
      };
      while (index < lines.length) {
        const line = lines[index];
        if (/^\s*```/.test(line)) {
          flush();
          const info = line.replace(/^\s*```/, '').trim();
          // Only a single language token may become a class name: an info string can carry extra
          // words ("js title=…"), and every one of them used to end up in the class list.
          const lang = /^[a-z0-9+#._-]{1,20}$/i.test(info) ? info.toLowerCase() : '';
          const code = [];
          index += 1;
          while (index < lines.length && !/^\s*```/.test(lines[index])) {
            code.push(lines[index]);
            index += 1;
          }
          index += 1;
          blocks.push(h('pre', { key: `md-c${id++}` }, h('code', { className: lang ? `lang-${lang}` : undefined }, code.join('\n'))));
          continue;
        }
        if (/^#{1,6}\s+/.test(line)) {
          flush();
          const level = line.match(/^#+/)[0].length;
          const tag = level <= 2 ? 'h3' : level === 3 ? 'h4' : 'h5';
          blocks.push(h(tag, { key: `md-h${id++}` }, renderInline(line.replace(/^#+\s+/, ''), `md-h${id}`)));
          index += 1;
          continue;
        }
        if (/^\s*(---+|\*\*\*+|___+)\s*$/.test(line)) {
          flush();
          blocks.push(h('hr', { key: `md-hr${id++}` }));
          index += 1;
          continue;
        }
        if (/^\s*>/.test(line)) {
          flush();
          const quote = [];
          while (index < lines.length && /^\s*>/.test(lines[index])) {
            quote.push(lines[index].replace(/^\s*>\s?/, ''));
            index += 1;
          }
          blocks.push(h('blockquote', { key: `md-q${id++}` }, renderInline(quote.join(' '), `md-q${id}`)));
          continue;
        }
        if (/^\s*\|.*\|\s*$/.test(line) && isTableSeparator(lines[index + 1] ?? '')) {
          flush();
          const cells = tableCells;
          const header = cells(line);
          index += 2; // 表头 + 分隔行
          const rows = [];
          while (index < lines.length && /^\s*\|.*\|\s*$/.test(lines[index])) {
            rows.push(cells(lines[index]));
            index += 1;
          }
          const tableId = id++;
          blocks.push(
            h(
              'table',
              { key: `md-t${tableId}`, className: 'md-table' },
              h('thead', null, h('tr', null, header.map((cell, cellIndex) => h('th', { key: `md-th${tableId}-${cellIndex}` }, renderInline(cell, `md-th${tableId}-${cellIndex}`))))),
              h(
                'tbody',
                null,
                rows.map((row, rowIndex) =>
                  h('tr', { key: `md-tr${tableId}-${rowIndex}` }, row.slice(0, header.length).map((cell, cellIndex) => h('td', { key: `md-td${tableId}-${rowIndex}-${cellIndex}` }, renderInline(cell, `md-td${tableId}-${rowIndex}-${cellIndex}`)))),
                ),
              ),
            ),
          );
          continue;
        }
        if (/^\s*([-*+]|\d+[.)])\s+/.test(line)) {
          flush();
          // 嵌套按缩进计算（最多 3 层）；列表项可带子列表，缩进不规范的退化为同级。
          const items = [];
          const stack = [{ depth: -1, children: items }];
          while (index < lines.length) {
            const match = /^(\s*)([-*+]|\d+[.)])\s+([\s\S]*)$/.exec(lines[index]);
            // The outer test matched but this stricter one did not. Advancing keeps the loop finite
            // instead of retrying the same line forever.
            if (!match) {
              index += 1;
              break;
            }
            const depth = Math.min(3, Math.floor(match[1].replace(/\t/g, '  ').length / 2));
            while (stack.length > 1 && stack[stack.length - 1].depth >= depth) stack.pop();
            const ordered = /^\d/.test(match[2]);
            const item = { text: match[3], ordered, start: ordered ? Number.parseInt(match[2], 10) || 1 : 1, children: [] };
            stack[stack.length - 1].children.push(item);
            stack.push({ depth, children: item.children });
            index += 1;
          }
          // A run that switches between ordered and unordered is two lists: one <ol> would
          // renumber the bullets, one <ul> would swallow the numbers. Consecutive items of the
          // same kind stay together, and an ordered run keeps the number it started at.
          const renderItems = (nodes, depth) => {
            const groups = [];
            for (const node of nodes) {
              const last = groups[groups.length - 1];
              if (last && last.ordered === node.ordered) last.nodes.push(node);
              else groups.push({ ordered: node.ordered, nodes: [node] });
            }
            return groups.map((group, groupIndex) => {
              const start = group.ordered && group.nodes[0].start > 1 ? group.nodes[0].start : undefined;
              return h(
                group.ordered ? 'ol' : 'ul',
                { key: `md-l${id++}-${groupIndex}`, start },
                group.nodes.map((item, itemIndex) =>
                  h(
                    'li',
                    { key: `md-li-${depth}-${groupIndex}-${itemIndex}` },
                    renderInline(item.text, `md-li-${depth}-${groupIndex}-${itemIndex}`),
                    item.children.length > 0 ? renderItems(item.children, depth + 1) : null,
                  ),
                ),
              );
            });
          };
          blocks.push(...renderItems(items, 0));
          continue;
        }
        if (line.trim() === '') {
          flush();
          index += 1;
          continue;
        }
        paragraph.push(line.trim());
        index += 1;
      }
      flush();
      return blocks;
    }

    /** Two lines of metadata shared by the list card and the modal header. */
    function summaryMetaLine(item) {
      const when = new Date(item.createdAt || Date.now());
      const pad = (value) => String(value).padStart(2, '0');
      const stamp = `${pad(when.getMonth() + 1)}-${pad(when.getDate())} ${pad(when.getHours())}:${pad(when.getMinutes())}`;
      return `${stamp} · ${item.sources.length} 条来源 · ${item.body.length} 字`;
    }

    /** The third view: saved summaries, newest first. */
    /**
     * Whether one summary matches the panel's search box.
     *
     * The same box filters pins, so people type the same kind of words here: a title, a sentence
     * from the body, or a source conversation's name. Terms are whitespace-separated and all must
     * appear (AND), case-insensitive — the behaviour a reader expects from one search box that
     * spans two kinds of records.
     */
    function summaryMatches(item, query) {
      const terms = String(query ?? '')
        .trim()
        .toLowerCase()
        .split(/\s+/)
        .filter(Boolean);
      if (terms.length === 0) return true;
      const sources = Array.isArray(item?.sources)
        ? item.sources.map((source) => `${source?.sessionTitle ?? ''} ${source?.excerpt ?? ''}`)
        : [];
      const haystack = [String(item?.title ?? ''), String(item?.body ?? ''), ...sources].join('\n').toLowerCase();
      return terms.every((term) => haystack.includes(term));
    }

    /** The summaries the search box keeps, in store order. */
    function filterSummaries(items, query) {
      return (Array.isArray(items) ? items : []).filter((item) => summaryMatches(item, query));
    }

    function SummaryList({ onOpen, onCreate, query = '', onClearSearch }) {
      const [items, setItems] = React.useState(() => summaryStore.items());
      React.useEffect(() => summaryStore.subscribe(() => setItems(summaryStore.items())), []);
      const [tasks, setTasks] = React.useState(() => summaryTaskState.items);
      // Streaming notifies ~16 times a second with the same array: repainting on every chunk is
      // waste. But "same array" is also why React would drop a running → error flip (the task
      // object is mutated in place), leaving the card saying "生成中" while the timer below kept
      // ticking. Track identity + status instead: repaint exactly when a card changes, and let the
      // seconds-timer effect clean itself up once nothing is running.
      const tasksSignature = React.useRef(tasks.map((task) => `${task.id}:${task.status}`).join('|'));
      React.useEffect(() => subscribeSummaryTasks(() => {
        const next = summaryTaskState.items;
        const signature = next.map((task) => `${task.id}:${task.status}`).join('|');
        if (signature === tasksSignature.current) return;
        tasksSignature.current = signature;
        setTasks([...next]);
      }), []);
      const [now, setNow] = React.useState(() => Date.now());
      React.useEffect(() => {
        if (!tasks.some((task) => task.status === 'running')) return undefined;
        const timer = window.setInterval(() => setNow(Date.now()), 1000);
        return () => window.clearInterval(timer);
      }, [tasks]);
      const searching = String(query ?? '').trim() !== '';
      const matched = filterSummaries(items, query);
      // A running generation has no title or body to match yet; while searching it would be noise.
      const visibleTasks = searching ? [] : tasks;
      if (items.length === 0 && tasks.length === 0) {
        return h(
          'div',
          { className: 'empty' },
          h('b', null, '还没有总结'),
          '在「本对话 / 全部」里点「选择」勾几条片段，再点「生成总结」。',
          h('button', { type: 'button', className: 'mini', onClick: onCreate }, '开始选择片段'),
        );
      }
      return h(
        'div',
        { className: 'scroll' },
        visibleTasks.map((task) =>
          h(
            'div',
            { key: task.id, className: 'summary-card is-task' },
            task.status === 'running'
              ? h('b', { className: 'summary-title' }, `生成中 · ${Math.max(0, Math.round((now - task.startedAt) / 1000))} 秒`)
              : h('b', { className: 'summary-title' }, '生成失败'),
            task.status === 'running'
              ? h(
                  'div',
                  { className: 'summary-actions' },
                  h('button', { type: 'button', className: 'mini', onClick: () => openSummaryModal({ kind: 'stream', taskId: task.id }) }, '查看'),
                  h('button', { type: 'button', className: 'mini', onClick: () => cancelSummaryTask(task.id) }, '取消'),
                )
              : h(
                  'div',
                  { className: 'summary-actions' },
                  h('div', { className: 'summary-meta' }, task.error),
                  h('button', { type: 'button', className: 'mini', onClick: () => retrySummaryTask(task.id) }, '重试'),
                  h('button', { type: 'button', className: 'mini', onClick: () => dismissSummaryTask(task.id) }, '删除'),
                ),
          ),
        ),
        searching && matched.length === 0
          ? h(
              'div',
              { className: 'empty' },
              h('b', null, '没有匹配的总结'),
              `没有标题、正文或来源包含「${String(query).trim()}」的总结。`,
              onClearSearch
                ? h('button', { type: 'button', className: 'mini', onClick: onClearSearch }, '清除搜索')
                : null,
            )
          : null,
        matched.map((item) =>
          h(
            'div',
            { key: item.id, className: 'summary-card', role: 'button', tabIndex: 0, onClick: () => onOpen(item.id), onKeyDown: (event) => (event.key === 'Enter' || event.key === ' ' ? onOpen(item.id) : null) },
            h('b', { className: 'summary-title' }, item.title),
            h('div', { className: 'summary-meta' }, summaryMetaLine(item)),
            item.draft
              ? h('span', { className: 'summary-draft' }, '草稿 · 剩 ' + Math.max(0, Math.ceil((SUMMARY_DRAFT_TTL_MS - (Date.now() - summaryLastActivity(item))) / 3600000)) + ' 小时')
              : null,
          ),
        ),
      );
    }

    /** Copy text, reporting what actually happened instead of assuming success. */
    async function copyText(text, okMessage) {
      try {
        if (!navigator.clipboard?.writeText) throw new Error('clipboard unavailable');
        // Await the write: announcing success while the promise is still pending is how a
        // refused copy reads as "已复制" while the text is silently lost.
        await navigator.clipboard.writeText(text);
        announce(okMessage ?? '已复制到剪贴板', 'info');
        return true;
      } catch (error) {
        console.error('[dsh-pins] 复制失败', error);
        announce('复制失败：浏览器不允许写剪贴板', 'error');
        return false;
      }
    }

    /** Group sources by conversation, keeping their order. */
    function groupSummarySources(sources) {
      const groups = new Map();
      for (const source of sources ?? []) {
        const key = String(source.sessionId ?? '') || 'unknown';
        if (!groups.has(key)) groups.set(key, { id: key, title: source.sessionTitle || '未命名对话', pins: [] });
        groups.get(key).pins.push(source);
      }
      return [...groups.values()];
    }

    /**
     * The conversation map: one node per conversation that has pins, edges only where a summary
     * actually joins two of them.
     *
     * No weak links. Two conversations are connected when the same summary cites passages from
     * both — a relation the user created on purpose and the only one the stored data can vouch
     * for. A summary spanning more than `maxSessionsPerSummary` conversations is counted instead
     * of drawn: C(k,2) edges from one long summary would drown the map.
     *
     * @param summaries - `summaryStore.items()`.
     * @param sessions - `[{ id, title, pins, updatedAt }]`.
     * @returns `{ nodes, edges, oversized }`; nodes keep the input order, edges sort by (a, b).
     */
    function buildConversationGraph(summaries, sessions, options) {
      const limit =
        Number.isFinite(options?.maxSessionsPerSummary) && options.maxSessionsPerSummary >= 2
          ? options.maxSessionsPerSummary
          : 6;
      const nodes = [];
      const byId = new Map();
      for (const session of sessions ?? []) {
        const id = String(session?.id ?? '');
        if (id === '') continue;
        const pins = Array.isArray(session.pins) ? session.pins : [];
        if (pins.length === 0) continue;
        const node = {
          id,
          title: typeof session.title === 'string' ? session.title.trim() : '',
          pinCount: pins.length,
          updatedAt: Number(session.updatedAt) || 0,
        };
        nodes.push(node);
        byId.set(id, node);
      }
      const pairs = new Map();
      let oversized = 0;
      for (const summary of summaries ?? []) {
        const ids = [];
        const seen = new Set();
        for (const source of Array.isArray(summary?.sources) ? summary.sources : []) {
          const id = String(source?.sessionId ?? '');
          if (id === '') continue;
          const node = byId.get(id);
          // A conversation with no pins is not on the map; a summary citing it links nothing.
          if (!node) continue;
          if (node.title === '' && typeof source.sessionTitle === 'string' && source.sessionTitle.trim() !== '') {
            node.title = source.sessionTitle.trim();
          }
          if (seen.has(id)) continue;
          seen.add(id);
          ids.push(id);
        }
        if (ids.length < 2) continue;
        if (ids.length > limit) {
          oversized += 1;
          continue;
        }
        ids.sort();
        for (let left = 0; left < ids.length; left += 1) {
          for (let right = left + 1; right < ids.length; right += 1) {
            const key = `${ids[left]}\u0000${ids[right]}`;
            const edge = pairs.get(key);
            if (edge) edge.weight += 1;
            else pairs.set(key, { a: ids[left], b: ids[right], weight: 1 });
          }
        }
      }
      const edges = [...pairs.values()].sort((left, right) =>
        left.a !== right.a ? (left.a < right.a ? -1 : 1) : left.b < right.b ? -1 : left.b > right.b ? 1 : 0,
      );
      return { nodes, edges, oversized };
    }

    /**
     * Color swatches a block can take. Hex stays legible in both host themes; the surface
     * mixes it with theme tokens instead of using it as a flat fill. Neutral is reserved
     * for the two "not really a project" blocks (missing source / untagged).
     */
    const MAP_BLOCK_PALETTE = ['#3b82f6', '#8b5cf6', '#10b981', '#f59e0b', '#ec4899', '#06b6d4', '#f97316', '#6366f1'];
    const MAP_BLOCK_NEUTRAL = '#64748b';
    /** First page of cards shown inside one block; the rest sits behind “还有 N 个”. */
    const MAP_PAGE_PROJECTS = 6;
    const MAP_PAGE_TAGS = 8;
    /** Block key of the untagged bucket; no real tag block can collide because tags start with “tag:”. */
    const MAP_TAG_UNTAGGED = '!untagged';

    /** FNV-1a; stable across reloads (unlike Math.random), so a block keeps its color. */
    function stableHash(value) {
      const text = String(value ?? '');
      let hash = 2166136261;
      for (let index = 0; index < text.length; index += 1) {
        hash ^= text.charCodeAt(index);
        hash = Math.imul(hash, 16777619);
      }
      return hash >>> 0;
    }

    /**
     * Give every block a theme color, in visual order.
     *
     * Colors may repeat once the palette runs out, but two adjacent colored blocks never
     * share a swatch. The choice is a stable hash of the block key rather than its index, so
     * a block does not change color just because another block appeared above it.
     *
     * @param ids - block keys in render order.
     * @param neutralIds - keys that should use the neutral swatch instead.
     * @returns one color string per id, in the same order.
     */
    function assignBlockColors(ids, neutralIds) {
      const neutral = neutralIds instanceof Set ? neutralIds : new Set(neutralIds ?? []);
      const colors = [];
      const recent = [];
      for (const raw of ids ?? []) {
        const id = String(raw);
        if (neutral.has(id)) {
          colors.push(MAP_BLOCK_NEUTRAL);
          continue;
        }
        const start = stableHash(id) % MAP_BLOCK_PALETTE.length;
        let picked = MAP_BLOCK_PALETTE[start];
        for (let step = 1; step < MAP_BLOCK_PALETTE.length && recent.includes(picked); step += 1) {
          picked = MAP_BLOCK_PALETTE[(start + step) % MAP_BLOCK_PALETTE.length];
        }
        colors.push(picked);
        recent.push(picked);
        if (recent.length > 2) recent.shift();
      }
      return colors;
    }

    /** Last path segment of a Windows or POSIX path, without touching the original string. */
    function mapPathTitle(path) {
      const text = String(path ?? '').replace(/[\\/]+$/, '');
      if (text === '') return '';
      const parts = text.split(/[\\/]/).filter(Boolean);
      return parts[parts.length - 1] ?? text;
    }

    function normalizeMapPath(path) {
      return String(path ?? '').trim().replace(/[\\/]+$/, '');
    }

    /**
     * Group pinned conversations into project blocks by the host's Workspaces.
     *
     * Workspace membership is authoritative when the host exposes it; otherwise sessions
     * fall back to their `cwd`, and only sessions the host does not know at all land in
     * “原会话不在本机”. The pure function takes sanitized rows/workspaces so it can be
     * tested without React or Cordis.
     *
     * Within a block the current conversation stays first (so pagination can never hide
     * the page the user is reading), then conversations with cross-project summary links,
     * then the most recently pinned. That keeps the hidden remainder from being the part
     * that carries the map’s relationships.
     *
     * @param input.graph - `buildConversationGraph` result: `{ nodes, edges, oversized }`.
     * @param input.rows - `{ id, cwd, presence }` for each session (`presence`: present|missing|unknown).
     * @param input.workspaces - `{ id, title, path, sessionIds }[]`, or null when unavailable.
     * @param input.currentSessionId - the conversation on screen, kept at the top of its block.
     * @returns `{ blocks, blocksById, nodeById, conversationBlock, neighbors, blockRelations }`.
     */
    function buildProjectBlocks(input) {
      const graph = input?.graph ?? {};
      const edges = Array.isArray(graph.edges) ? graph.edges : [];
      const rawNodes = Array.isArray(graph.nodes) ? graph.nodes : [];
      const currentSessionId = String(input?.currentSessionId ?? '');
      const nodeById = new Map();
      for (const raw of rawNodes) {
        const id = String(raw?.id ?? '');
        if (id === '' || nodeById.has(id)) continue;
        nodeById.set(id, {
          ...raw,
          id,
          title: typeof raw?.title === 'string' ? raw.title.trim() : '',
          pinCount: Number(raw?.pinCount) || 0,
          updatedAt: Number(raw?.updatedAt) || 0,
          current: currentSessionId !== '' && id === currentSessionId,
        });
      }
      const rowById = new Map();
      for (const row of Array.isArray(input?.rows) ? input.rows : []) {
        const id = String(row?.id ?? '');
        if (id !== '') rowById.set(id, row);
      }
      const workspaces = Array.isArray(input?.workspaces) ? input.workspaces : null;
      const descriptors = new Map();
      const members = new Map();
      const blockOfNode = new Map();
      const describe = (id, kind, title, path) => {
        if (!descriptors.has(id)) descriptors.set(id, { id, kind, title, path });
        return id;
      };
      const add = (blockId, nodeId) => {
        if (!members.has(blockId)) members.set(blockId, []);
        members.get(blockId).push(nodeId);
        blockOfNode.set(nodeId, blockId);
      };

      if (workspaces) {
        const workspaceOfSession = new Map();
        for (const workspace of workspaces) {
          const workspaceId = String(workspace?.id ?? '');
          if (workspaceId === '') continue;
          const blockId = describe(
            `project:ws:${workspaceId}`,
            'workspace',
            String(workspace?.title ?? '').trim() || mapPathTitle(workspace?.path) || '未命名工作区',
            normalizeMapPath(workspace?.path),
          );
          for (const session of Array.isArray(workspace?.sessionIds) ? workspace.sessionIds : []) {
            const id = String(session);
            if (nodeById.has(id) && !workspaceOfSession.has(id)) workspaceOfSession.set(id, blockId);
          }
        }
        for (const id of nodeById.keys()) {
          const claimed = workspaceOfSession.get(id);
          if (claimed) {
            add(claimed, id);
            continue;
          }
          if (rowById.get(id)?.presence === 'missing') {
            add(describe('project:missing', 'missing', '原会话不在本机', ''), id);
          } else {
            add(describe('project:ungrouped', 'ungrouped', '未分组', ''), id);
          }
        }
      } else {
        // No workspace service (older host): cwd is the best project key available.
        for (const id of nodeById.keys()) {
          const row = rowById.get(id);
          if (row?.presence === 'missing') {
            add(describe('project:missing', 'missing', '原会话不在本机', ''), id);
            continue;
          }
          const cwd = normalizeMapPath(row?.cwd);
          if (cwd === '') {
            add(describe('project:ungrouped', 'ungrouped', '未分组', ''), id);
            continue;
          }
          const blockId = `project:cwd:${cwd}`;
          describe(blockId, 'cwd', mapPathTitle(cwd) || '未分组', cwd);
          add(blockId, id);
        }
      }

      // Neighbor maps and block-level aggregate weights, built once.
      const neighbors = new Map();
      const blockRelations = new Map();
      const addWeight = (map, from, to, weight) => {
        if (!map.has(from)) map.set(from, new Map());
        const inner = map.get(from);
        inner.set(to, (inner.get(to) || 0) + weight);
      };
      for (const edge of edges) {
        const a = String(edge?.a ?? '');
        const b = String(edge?.b ?? '');
        const weight = Number(edge?.weight);
        if (!nodeById.has(a) || !nodeById.has(b) || !(weight > 0)) continue;
        addWeight(neighbors, a, b, weight);
        addWeight(neighbors, b, a, weight);
        const blockA = blockOfNode.get(a);
        const blockB = blockOfNode.get(b);
        if (blockA && blockB && blockA !== blockB) {
          addWeight(blockRelations, blockA, blockB, weight);
          addWeight(blockRelations, blockB, blockA, weight);
        }
      }

      const order = [];
      if (workspaces) {
        for (const workspace of workspaces) {
          const id = `project:ws:${String(workspace?.id ?? '')}`;
          if (members.has(id) && !order.includes(id)) order.push(id);
        }
        for (const id of ['project:ungrouped', 'project:missing']) {
          if (members.has(id) && !order.includes(id)) order.push(id);
        }
      } else {
        const cwdIds = [...descriptors.values()]
          .filter((descriptor) => descriptor.kind === 'cwd' && members.has(descriptor.id))
          .sort((left, right) => left.title.localeCompare(right.title, 'zh-Hans-CN') || left.path.localeCompare(right.path))
          .map((descriptor) => descriptor.id);
        order.push(...cwdIds);
        for (const id of ['project:ungrouped', 'project:missing']) {
          if (members.has(id) && !order.includes(id)) order.push(id);
        }
      }

      const blocks = order.map((blockId) => {
        const descriptor = descriptors.get(blockId);
        const blockNodes = (members.get(blockId) ?? []).map((id) => nodeById.get(id)).filter(Boolean);
        const crossWeight = new Map();
        for (const node of blockNodes) {
          let sum = 0;
          for (const [other, weight] of neighbors.get(node.id) ?? []) {
            if (blockOfNode.get(other) !== blockId) sum += weight;
          }
          crossWeight.set(node.id, sum);
        }
        blockNodes.sort((left, right) => {
          if (left.current !== right.current) return left.current ? -1 : 1;
          const lw = crossWeight.get(left.id) || 0;
          const rw = crossWeight.get(right.id) || 0;
          if (lw !== rw) return rw - lw;
          if (left.updatedAt !== right.updatedAt) return right.updatedAt - left.updatedAt;
          return left.id.localeCompare(right.id);
        });
        return {
          ...descriptor,
          conversations: blockNodes,
          totalPins: blockNodes.reduce((sum, node) => sum + (Number(node.pinCount) || 0), 0),
        };
      });
      const blocksById = new Map(blocks.map((block) => [block.id, block]));
      const conversationBlock = new Map();
      for (const [nodeId, blockId] of blockOfNode) conversationBlock.set(nodeId, blockId);
      return { blocks, blocksById, nodeById, conversationBlock, neighbors, blockRelations };
    }

    /**
     * The drill layer's Tag blocks.
     *
     * A pin belongs to every tag it carries, so its card appears in each of those blocks;
     * `copies` keeps the identity (one pin id → its block keys) that hover uses to light
     * every copy at once. Pins with no tag live in one untagged block, last. Tag-pair
     * overlap counts replace the old shared-tag edges: the grouping itself already says
     * “these pins share a tag”, and only the *intersections* need lines (on hover).
     *
     * @param pins - `store.list(sessionId)` (order preserved inside each block).
     * @returns `{ blocks, copies, overlaps, relations, pinById }`.
     */
    function buildTagBlocks(pins) {
      const rawPins = Array.isArray(pins) ? pins : [];
      const blocks = new Map();
      const copies = new Map();
      const pinById = new Map();
      const ensureBlock = (tag) => {
        const key = tag === null ? MAP_TAG_UNTAGGED : `tag:${tag}`;
        if (!blocks.has(key)) {
          blocks.set(key, {
            id: key,
            tag,
            label: tag === null ? '未打标签' : `#${tag}`,
            pinIds: [],
          });
        }
        return blocks.get(key);
      };
      for (const pin of rawPins) {
        const id = typeof pin?.id === 'string' ? pin.id : '';
        if (id === '' || pinById.has(id)) continue;
        pinById.set(id, pin);
        const tags = [];
        const seen = new Set();
        for (const raw of Array.isArray(pin.tags) ? pin.tags : []) {
          const tag = normalizeTag(raw);
          if (tag === '' || seen.has(tag)) continue;
          seen.add(tag);
          tags.push(tag);
        }
        const keys = [];
        if (tags.length === 0) {
          keys.push(ensureBlock(null).id);
        } else {
          for (const tag of tags) keys.push(ensureBlock(tag).id);
        }
        for (const key of keys) blocks.get(key).pinIds.push(id);
        copies.set(id, keys);
      }
      const ordered = [...blocks.values()].sort((left, right) => {
        if (left.tag === null) return 1;
        if (right.tag === null) return -1;
        return right.pinIds.length - left.pinIds.length || left.tag.localeCompare(right.tag, 'zh-Hans-CN');
      });
      const pairMap = new Map();
      for (const keys of copies.values()) {
        if (keys.length < 2) continue;
        for (let left = 0; left < keys.length; left += 1) {
          for (let right = left + 1; right < keys.length; right += 1) {
            const a = keys[left] < keys[right] ? keys[left] : keys[right];
            const b = keys[left] < keys[right] ? keys[right] : keys[left];
            const key = `${a}\u0000${b}`;
            pairMap.set(key, (pairMap.get(key) || 0) + 1);
          }
        }
      }
      const overlaps = [];
      const relations = new Map();
      for (const [key, count] of pairMap) {
        const separator = key.indexOf('\u0000');
        const a = key.slice(0, separator);
        const b = key.slice(separator + 1);
        overlaps.push({ a, b, count });
        if (!relations.has(a)) relations.set(a, new Map());
        if (!relations.has(b)) relations.set(b, new Map());
        relations.get(a).set(b, count);
        relations.get(b).set(a, count);
      }
      overlaps.sort((left, right) => (
        left.a !== right.a ? (left.a < right.a ? -1 : 1) : left.b !== right.b ? (left.b < right.b ? -1 : 1) : 0
      ));
      return { blocks: ordered, copies, overlaps, relations, pinById };
    }

    /** Read the host Workspace rows, or null when this host has no workspace service. */
    function readWorkspaceBlocks(context) {
      try {
        const service = context?.get?.('workspaces') ?? null;
        const snapshot = service?.list?.getSnapshot?.() ?? null;
        if (!snapshot || !Array.isArray(snapshot.items)) return null;
        // Workspace follow is still loading: cwd fallback is better than flashing every
        // session into “未分组” for a frame.
        if (snapshot.phase && snapshot.phase !== 'ready' && snapshot.items.length === 0) return null;
        return snapshot.items
          .map((row) => ({
            id: String(row?.workspaceId ?? ''),
            title: typeof row?.title === 'string' ? row.title.trim() : '',
            path: typeof row?.path === 'string' ? row.path : '',
            sessionIds: Array.isArray(row?.sessionIds) ? row.sessionIds.map(String) : [],
          }))
          .filter((row) => row.id !== '');
      } catch (error) {
        console.warn('[dsh-pins] 读取工作区列表失败', error);
        return null;
      }
    }

    /** The session row's cwd from the host list snapshot; empty when unavailable. */
    function readSessionCwd(context, sessionId) {
      try {
        const row = context?.get?.('sessions')?.list?.getSnapshot?.()?.byId?.[sessionId];
        return typeof row?.cwd === 'string' ? row.cwd : '';
      } catch {
        return '';
      }
    }

    /**
     * One summary's ego graph: the summary in the middle, its conversations around it, and the
     * passages around each conversation.
     *
     * Pure SVG, no graph library. Both rings are capped (12 conversations, 10 passages each):
     * an ego graph stays readable only while small, and a wide selection otherwise turns into
     * a hairball that says nothing. What is cut is counted, not hidden.
     */
    function SummaryGraph({ item }) {
      const groups = groupSummarySources(item.sources).slice(0, 12);
      const [view, setView] = React.useState({ k: 1, x: 0, y: 0 });
      const drag = React.useRef(null);
      const cursorPoint = (event) => {
        const rect = event.currentTarget.getBoundingClientRect();
        return {
          x: ((event.clientX - rect.left) / Math.max(1, rect.width)) * 640,
          y: ((event.clientY - rect.top) / Math.max(1, rect.height)) * 380,
        };
      };
      const zoomAt = (event, point, factor) => {
        event.preventDefault();
        setView((current) => {
          const k = Math.min(3, Math.max(0.5, current.k * factor));
          const ratio = k / current.k;
          return { k, x: point.x - (point.x - current.x) * ratio, y: point.y - (point.y - current.y) * ratio };
        });
      };
      const width = 640;
      const height = 380;
      const cx = width / 2;
      const cy = height / 2;
      const ring = 122;
      const spread = 36;
      const nodes = groups.map((group, index) => {
        const angle = (Math.PI * 2 * index) / Math.max(1, groups.length) - Math.PI / 2;
        const x = cx + Math.cos(angle) * ring;
        const y = cy + Math.sin(angle) * ring;
        const shownCount = Math.min(10, group.pins.length);
        const shown = group.pins.slice(0, shownCount).map((pin, pinIndex) => {
          const pinAngle = (Math.PI * 2 * pinIndex) / Math.max(1, shownCount);
          return { key: pin.pinId, x: x + Math.cos(pinAngle) * spread, y: y + Math.sin(pinAngle) * spread };
        });
        return { group, x, y, shown, hidden: group.pins.length - shown.length };
      });
      const svg = h(
        'svg',
        {
          className: 'summary-graph',
          viewBox: '0 0 640 380',
          role: 'img',
          'aria-label': '总结与来源的关系图',
          onWheel: (event) => zoomAt(event, cursorPoint(event), event.deltaY < 0 ? 1.12 : 0.89),
          onPointerDown: (event) => {
            event.currentTarget.setPointerCapture?.(event.pointerId);
            const point = cursorPoint(event);
            drag.current = { pointerId: event.pointerId, x: point.x, y: point.y };
          },
          onPointerMove: (event) => {
            if (!drag.current || drag.current.pointerId !== event.pointerId) return;
            const point = cursorPoint(event);
            const dx = point.x - drag.current.x;
            const dy = point.y - drag.current.y;
            drag.current = { ...drag.current, x: point.x, y: point.y };
            setView((current) => ({ ...current, x: current.x + dx, y: current.y + dy }));
          },
          onPointerUp: () => {
            drag.current = null;
          },
          onPointerCancel: () => {
            drag.current = null;
          },
        },
        h('g', { transform: `translate(${view.x} ${view.y}) scale(${view.k})` },
          nodes.map((node) => h('line', { key: 'e-' + node.group.id, x1: cx, y1: cy, x2: node.x, y2: node.y, className: 'edge' })),
        nodes.map((node) => h('line', { key: 'e-' + node.group.id, x1: cx, y1: cy, x2: node.x, y2: node.y, className: 'edge' })),
        nodes.flatMap((node) =>
          node.shown.map((pin) => h('line', { key: 'pe-' + node.group.id + '-' + pin.key, x1: node.x, y1: node.y, x2: pin.x, y2: pin.y, className: 'edge-soft' })),
        ),
        nodes.flatMap((node) =>
          node.shown.map((pin) => h('circle', { key: 'pn-' + node.group.id + '-' + pin.key, cx: pin.x, cy: pin.y, r: 2.5, className: 'pin' })),
        ),
        nodes.map((node) =>
          h(
            'g',
            { key: 'g-' + node.group.id },
            h('circle', { cx: node.x, cy: node.y, r: 7, className: 'conversation' }),
            h('text', { x: node.x, y: node.y - 12, textAnchor: 'middle', className: 'label' }, node.group.title.slice(0, 12)),
            h('text', { x: node.x, y: node.y + 20, textAnchor: 'middle', className: 'count' }, node.group.pins.length + ' 条' + (node.hidden > 0 ? '（+' + node.hidden + '）' : '')),
          ),
        ),
        h('circle', { cx, cy, r: 26, className: 'center' }),
        h('text', { x: cx, y: cy + 4, textAnchor: 'middle', className: 'center-label' }, '总结'),
        ),
      );
      return h(
        'div',
        { className: 'summary-graph-wrap' },
        svg,
        h(
          'div',
          { className: 'graph-tools' },
          h('button', { type: 'button', className: 'mini', onClick: (event) => zoomAt(event, { x: 320, y: 190 }, 1.2) }, '＋'),
          h('button', { type: 'button', className: 'mini', onClick: (event) => zoomAt(event, { x: 320, y: 190 }, 0.83) }, '－'),
          h('button', { type: 'button', className: 'mini', onClick: () => setView({ k: 1, x: 0, y: 0 }) }, '重置'),
        ),
      );
    }

    /** How far a neighbour is allowed to be pushed, in world pixels. */
    const NEIGHBOR_AMPLITUDE = 16;

    /**
     * The visual displacement of one neighbour while a card is dragged.
     *
     * Direction: away from the dragged card, from the neighbour's own base position. Magnitude:
     * ramps with the drag distance (so a nudge barely moves anything), falls off with distance and
     * is scaled by the settle decay afterwards. This is a *drawing* offset — it never touches the
     * committed layout, so "your cards stay where you put them" survives it.
     */
    function neighborDisplacement(dx, dy, options) {
      const amplitude = Number.isFinite(options?.amplitude) ? options.amplitude : NEIGHBOR_AMPLITUDE;
      const dragDistance = Number.isFinite(options?.dragDistance) ? options.dragDistance : 0;
      const scale = Number.isFinite(options?.scale) ? options.scale : 1;
      const length = Math.hypot(Number(dx) || 0, Number(dy) || 0);
      if (length === 0 || amplitude === 0 || scale <= 0) return { dx: 0, dy: 0 };
      const progress = Math.min(1, Math.max(0, dragDistance) / 120);
      const falloff = 1 / (1 + length / 400);
      const magnitude = amplitude * progress * falloff * scale;
      return { dx: ((Number(dx) || 0) / length) * magnitude, dy: ((Number(dy) || 0) / length) * magnitude };
    }

    /**
     * One frame of the drag spring.
     *
     * Deliberately a pure function: the probe runs it thousands of times without a browser, and
     * the component keeps all of its state in a ref. `dtFrames` is the frame delta normalised to
     * 60fps, so a 144Hz pointer behaves like a 60Hz one.
     *
     * @returns the next position/velocity and whether it has come to rest.
     */
    function springStep(state, target, dtFrames, options) {
      // Defaults are tuned against the probe: ~6% overshoot and ~20 frames to rest, which is the
      // "jelly" feel without the spring-bed wobble. The first draft (0.22 / 0.84) was severely
      // under-damped — measured 54% overshoot — and explicit Euler made the feel depend on the
      // refresh rate.
      const stiffness = Number.isFinite(options?.stiffness) ? options.stiffness : 0.19;
      const damping = Number.isFinite(options?.damping) ? options.damping : 0.56;
      const dt = Math.min(3, Math.max(0.25, Number.isFinite(dtFrames) ? dtFrames : 1));
      const x0 = Number(state?.x) || 0;
      const y0 = Number(state?.y) || 0;
      const vx0 = Number(state?.vx) || 0;
      const vy0 = Number(state?.vy) || 0;
      const tx = Number(target?.x) || 0;
      const ty = Number(target?.y) || 0;
      // k and the per-frame damping factor are the unitless inputs; the closed form works in
      // omega/zeta so that any frame delta lands on the same trajectory.
      const omega = Math.sqrt(Math.max(0.0001, stiffness));
      const ratio = Math.min(0.9999, Math.max(0.01, damping));
      const zeta = Math.min(0.95, Math.max(0.05, -Math.log(ratio) / (2 * omega)));
      const solve = (u0, v0) => {
        const decay = Math.exp(-zeta * omega * dt);
        const wd = omega * Math.sqrt(1 - zeta * zeta);
        if (wd < 0.05) {
          // Near-critical: the closed form degenerates, so use the limit case.
          const drift = v0 + omega * u0;
          return {
            u: (u0 + drift * dt) * decay,
            v: (v0 - omega * drift * dt) * decay,
          };
        }
        const a = u0;
        const b = (v0 + zeta * omega * u0) / wd;
        const cos = Math.cos(wd * dt);
        const sin = Math.sin(wd * dt);
        return {
          u: decay * (a * cos + b * sin),
          v: decay * ((wd * b - zeta * omega * a) * cos - (zeta * omega * b + wd * a) * sin),
        };
      };
      const ux = solve(x0 - tx, vx0);
      const uy = solve(y0 - ty, vy0);
      const nx = tx + ux.u;
      const ny = ty + uy.u;
      const done = Math.abs(ux.v) < 0.05 && Math.abs(uy.v) < 0.05 && Math.abs(ux.u) < 0.5 && Math.abs(uy.u) < 0.5;
      return { x: nx, y: ny, vx: ux.v, vy: uy.v, done };
    }

    /**
     * Push a dragged block out of the blocks it was dropped on.
     *
     * This is the block-map version of the old card rule (“no two cards overlap”). Blocks have
     * different heights, so both boxes come from the caller instead of a fixed card size.
     * Separation moves along the axis with the smaller overlap, toward the nearer clear side,
     * for a bounded number of rounds; the final check is an exact box-overlap test, so the gap
     * is breathing room, not the correctness condition. When no clear spot is found the caller
     * keeps the previous committed offset rather than accepting an overlap.
     *
     * @param candidate - dropped top-left in world coordinates.
     * @param box - dragged block `{ width, height }`.
     * @param obstacles - other blocks `{ x, y, width, height }` at their committed positions.
     * @param options - `{ gap, rounds }`; defaults are 16px and 24 rounds.
     * @returns `{ x, y }` with no overlap, or null when there is no clear position.
     */
    function settleBlockPosition(candidate, box, obstacles, options) {
      const gap = Number.isFinite(options?.gap) ? options.gap : 16;
      const rounds = Number.isFinite(options?.rounds) ? options.rounds : 24;
      const width = Math.max(0, Number(box?.width) || 0);
      const height = Math.max(0, Number(box?.height) || 0);
      let x = Number(candidate?.x) || 0;
      let y = Number(candidate?.y) || 0;
      const list = (Array.isArray(obstacles) ? obstacles : [])
        .map((other) => ({
          x: Number(other?.x) || 0,
          y: Number(other?.y) || 0,
          width: Math.max(0, Number(other?.width) || 0),
          height: Math.max(0, Number(other?.height) || 0),
        }))
        .filter((other) => other.width > 0 && other.height > 0);
      for (let round = 0; round < rounds; round += 1) {
        let moved = false;
        for (const other of list) {
          const overlapX = Math.min(x + width + gap, other.x + other.width + gap) - Math.max(x, other.x);
          const overlapY = Math.min(y + height + gap, other.y + other.height + gap) - Math.max(y, other.y);
          if (overlapX <= 0 || overlapY <= 0) continue;
          if (overlapX < overlapY) {
            const before = other.x - width - gap;
            const after = other.x + other.width + gap;
            x = Math.abs(before - x) <= Math.abs(after - x) ? before : after;
          } else {
            const before = other.y - height - gap;
            const after = other.y + other.height + gap;
            y = Math.abs(before - y) <= Math.abs(after - y) ? before : after;
          }
          moved = true;
        }
        if (!moved) break;
      }
      const overlaps = list.some((other) => {
        const overlapX = Math.min(x + width, other.x + other.width) - Math.max(x, other.x);
        const overlapY = Math.min(y + height, other.y + other.height) - Math.max(y, other.y);
        return overlapX > 0 && overlapY > 0;
      });
      return overlaps ? null : { x, y };
    }

    /** Set when a cross-Session jump is waiting for the view slot to re-render for its target. */
    let pendingChatTarget = '';

    /**
     * Jump once the passage's row exists.
     *
     * The host renders only the active conversation view, so while the map is on screen the
     * transcript is not in the DOM at all — calling jumpToPin immediately made every click report
     * "not loaded" while the view switch was simply still in progress. Wait (up to ~2s) for the
     * row, then jump. If it never appears, run the jump anyway because it may page history, and
     * only report failure after paging has had its own window to succeed.
     */
    function jumpWhenMounted(pin, context, onSettled) {
      const settled = () => {
        if (typeof onSettled === 'function') onSettled();
      };
      const rowKey = pin?.anchor?.flowKey;
      const rowAt = () => (typeof rowKey === 'string' && rowKey !== '' ? findFlowRow(rowKey) : null);
      const mounted = () =>
        typeof rowKey === 'string' && rowKey !== '' ? findFlowRow(rowKey, { includeHidden: true }) : null;
      /** Whether the passage (or at least its row) currently sits inside the scroll viewport. */
      const inView = () => {
        const row = rowAt() ?? mounted();
        if (!row) return false;
        let target = row;
        try {
          const located = locateQuote(row, pin);
          if (located?.range) target = located.range;
        } catch (error) {
          /* the row may be mid-render; its own box is enough */
        }
        let box = null;
        try {
          box = target.getBoundingClientRect();
        } catch (error) {
          return false;
        }
        if (!box || (box.height === 0 && box.width === 0)) return false;
        const scroller = findScroller();
        if (!scroller) return box.top >= 0 && box.bottom <= window.innerHeight;
        const area = scroller.getBoundingClientRect();
        return box.bottom > area.top + 8 && box.top < area.bottom - 8;
      };
      const watchPaging = (frames) => {
        if (frames <= 0) {
          settled();
          announceHere('这条消息还没加载进当前窗口：先向上滚动加载历史，再点一次。', 'error');
          return;
        }
        window.requestAnimationFrame(() => {
          if (mounted()) return;
          watchPaging(frames - 1);
        });
      };
      // The host restores the chat's own scroll position while it mounts. Give that a couple of
      // frames first; if it still lands after our jump, `inView` catches it and the jump repeats.
      const settle = (attempts) => {
        window.requestAnimationFrame(() => {
          window.requestAnimationFrame(() => {
            jumpToPin(pin, context);
            settled();
            if (attempts <= 0) return;
            window.setTimeout(() => {
              if (!inView()) settle(attempts - 1);
            }, 320);
          });
        });
      };
      let waited = 0;
      const step = () => {
        if (mounted()) {
          settle(2);
          return;
        }
        if (waited < 120) {
          waited += 1;
          window.requestAnimationFrame(step);
          return;
        }
        let verdict = 'missing';
        try {
          verdict = jumpToPin(pin, context);
        } catch (error) {
          console.error('[dsh-pins] 跳回原文失败', error);
        }
        if (verdict !== 'missing') return;
        watchPaging(120);
      };
      window.requestAnimationFrame(step);
    }

    const MAP_HOVER_DELAY = 160;
    const MAP_HOVER_CLEAR_DELAY = 200;
    const MAP_SVG_NS = 'http://www.w3.org/2000/svg';

    const mapFocusKey = (focus) => (focus ? JSON.stringify([focus.kind, focus.id, focus.tag ?? '']) : '');
    const sameMapFocus = (left, right) => mapFocusKey(left) === mapFocusKey(right);

    /** Attributes a hoverable element (or a pin badge) carries for event delegation. */
    function mapFocusAttrs(prefix, focus) {
      const attrs = {
        [`data-map-${prefix}-kind`]: focus.kind,
        [`data-map-${prefix}-id`]: focus.id,
      };
      if (focus.tag !== undefined) attrs[`data-map-${prefix}-tag`] = focus.tag;
      return attrs;
    }

    function mapReadFocus(element, prefix) {
      if (!element || typeof element.getAttribute !== 'function') return null;
      const kind = element.getAttribute(`data-map-${prefix}-kind`);
      const id = element.getAttribute(`data-map-${prefix}-id`);
      if (kind === null || id === null) return null;
      const focus = { kind, id };
      const tag = element.getAttribute(`data-map-${prefix}-tag`);
      if (tag !== null) focus.tag = tag;
      return focus;
    }

    function mapBoundaryPoint(rect, target) {
      const cx = rect.x + rect.w / 2;
      const cy = rect.y + rect.h / 2;
      const dx = target.x - cx;
      const dy = target.y - cy;
      if (!dx && !dy) return { x: cx, y: cy };
      const sx = dx === 0 ? Infinity : (rect.w / 2) / Math.abs(dx);
      const sy = dy === 0 ? Infinity : (rect.h / 2) / Math.abs(dy);
      const s = Math.min(sx, sy);
      return { x: cx + dx * s, y: cy + dy * s };
    }

    /** DOM rect in world coordinates (independent of the current pan/zoom transform). */
    function mapLocalRect(element, worldRect, scale) {
      if (!element || !worldRect) return null;
      const rect = element.getBoundingClientRect();
      if (!rect || (rect.width === 0 && rect.height === 0)) return null;
      const k = scale || 1;
      return {
        x: (rect.left - worldRect.left) / k,
        y: (rect.top - worldRect.top) / k,
        w: rect.width / k,
        h: rect.height / k,
      };
    }

    function mapClientCenter(element) {
      const rect = element?.getBoundingClientRect?.();
      return rect ? { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 } : null;
    }

    function mapReducedMotion() {
      try {
        return globalThis.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches === true;
      } catch {
        return false;
      }
    }

    /**
     * Draw one map edge (path, optional endpoint dot, optional label) into the SVG layer.
     * The line layer sits above blocks in z-order so hover lines inside a block stay visible
     * even though each block paints its own opaque surface.
     */
    function mapDrawEdge(svg, aRect, bRect, options) {
      if (!svg || !aRect || !bRect) return;
      const aCenter = { x: aRect.x + aRect.w / 2, y: aRect.y + aRect.h / 2 };
      const bCenter = { x: bRect.x + bRect.w / 2, y: bRect.y + bRect.h / 2 };
      const a = mapBoundaryPoint(aRect, bCenter);
      const b = mapBoundaryPoint(bRect, aCenter);
      const dx = b.x - a.x;
      const dy = b.y - a.y;
      const length = Math.hypot(dx, dy) || 1;
      const bend = Math.min(30, length * 0.1) * (length > 90 ? 1 : 0.25);
      const mx = (a.x + b.x) / 2 + (-dy / length) * bend;
      const my = (a.y + b.y) / 2 + (dx / length) * bend;
      const path = document.createElementNS(MAP_SVG_NS, 'path');
      path.setAttribute('d', `M ${a.x.toFixed(2)} ${a.y.toFixed(2)} Q ${mx.toFixed(2)} ${my.toFixed(2)} ${b.x.toFixed(2)} ${b.y.toFixed(2)}`);
      path.setAttribute('class', `dsh-pins-map-edge ${options?.cls || 'base'}`);
      path.style.strokeWidth = String(options?.width || 1.4);
      if (options?.color) path.style.stroke = options.color;
      svg.appendChild(path);
      if (options?.dot) {
        const dot = document.createElementNS(MAP_SVG_NS, 'circle');
        dot.setAttribute('class', 'dsh-pins-map-edge-dot');
        dot.setAttribute('cx', b.x.toFixed(2));
        dot.setAttribute('cy', b.y.toFixed(2));
        dot.setAttribute('r', '2.8');
        if (options?.color) dot.style.stroke = options.color;
        svg.appendChild(dot);
      }
      if (options?.label) {
        const lx = (a.x + 2 * mx + b.x) / 4;
        const ly = (a.y + 2 * my + b.y) / 4 - 7;
        const text = document.createElementNS(MAP_SVG_NS, 'text');
        text.setAttribute('class', 'dsh-pins-map-edge-label');
        text.setAttribute('x', lx.toFixed(2));
        text.setAttribute('y', ly.toFixed(2));
        text.setAttribute('text-anchor', 'middle');
        text.textContent = options.label;
        svg.appendChild(text);
      }
    }

    /**
     * The fragment map: project blocks on the global layer, Tag blocks after drilling in.
     *
     * The React tree only describes structure. Hover focus, pinned focus, edge drawing, block
     * drag, pan/zoom and fit are imperative: pointer movement must not re-render every card,
     * and panning must not put a React commit on every frame. Data changes (a pin added, a
     * summary saved, a Workspace renamed) are the only things that rebuild the map.
     *
     * The map is read-only with respect to user data: drag offsets, block folds and page
     * positions are memory-only and never touch localStorage.
     */
    function PinsMapView(props) {
      const { sessionId, context, openView } = props ?? {};
      const [revision, setRevision] = React.useState(0);
      React.useEffect(() => {
        const bump = () => setRevision((value) => value + 1);
        const offPins = store.subscribe(bump);
        const offSummaries = summaryStore.subscribe(bump);
        return () => {
          offPins();
          offSummaries();
        };
      }, []);
      React.useEffect(() => {
        const offs = [];
        try {
          const list = context?.get?.('sessions')?.list;
          if (list && typeof list.subscribe === 'function') offs.push(list.subscribe(() => setRevision((value) => value + 1)));
        } catch (error) {
          console.warn('[dsh-pins] 订阅会话列表失败', error);
        }
        try {
          const list = context?.get?.('workspaces')?.list;
          if (list && typeof list.subscribe === 'function') offs.push(list.subscribe(() => setRevision((value) => value + 1)));
        } catch (error) {
          console.warn('[dsh-pins] 订阅工作区列表失败', error);
        }
        return () => {
          for (const off of offs) {
            try {
              if (typeof off === 'function') off();
            } catch {
              /* unsubscribing is best-effort */
            }
          }
        };
      }, [context]);

      const [focus, setFocus] = React.useState(null);
      const [lineMode, setLineMode] = React.useState('off');
      const [shown, setShown] = React.useState(() => ({ projects: {}, tags: {} }));
      const [folded, setFolded] = React.useState(() => ({ projects: new Set(), tags: new Set() }));
      const [pinned, setPinned] = React.useState(null);
      const [pending, setPending] = React.useState(false);
      const [size, setSize] = React.useState({ width: 0, height: 0 });

      const bodyRef = React.useRef(null);
      const worldRef = React.useRef(null);
      const blocksHostRef = React.useRef(null);
      const edgeRef = React.useRef(null);
      const popRef = React.useRef(null);
      const viewRef = React.useRef({ k: 1, x: 0, y: 0 });
      const offsetsRef = React.useRef(new Map());
      const domRef = React.useRef({ blocks: new Map(), convCards: new Map(), pinCards: new Map(), colors: new Map() });
      const hoverRef = React.useRef(null);
      const pendingHoverRef = React.useRef(null);
      const hoverTimerRef = React.useRef(0);
      const hoverClearTimerRef = React.useRef(0);
      const pinnedRef = React.useRef(null);
      pinnedRef.current = pinned;
      const dragRef = React.useRef(null);
      const suppressHeaderClickRef = React.useRef(false);
      const fittedForRef = React.useRef(undefined);
      const apiRef = React.useRef(null);
      const gestureCleanupRef = React.useRef(null);

      const sessions = React.useMemo(() => store.sessions(), [revision]);
      const workspaces = React.useMemo(() => readWorkspaceBlocks(context), [context, revision]);
      const projectModel = React.useMemo(() => {
        const rows = sessions.map(([id, entry]) => ({
          id: String(id),
          title: readSessionTitle(context, id) || (typeof entry?.title === 'string' ? entry.title : ''),
          pins: entry?.pins,
          updatedAt: Number(entry?.updatedAt) || 0,
          cwd: readSessionCwd(context, id),
          presence: sessionPresence(context, id),
        }));
        const graph = buildConversationGraph(summaryStore.items(), rows);
        const built = buildProjectBlocks({
          graph,
          rows: rows.map(({ id, cwd, presence }) => ({ id, cwd, presence })),
          workspaces,
          currentSessionId: sessionId,
        });
        const colors = assignBlockColors(built.blocks.map((block) => block.id), new Set(['project:missing']));
        const blocks = built.blocks.map((block, index) => ({ ...block, color: colors[index] }));
        return {
          graph,
          blocks,
          blocksById: new Map(blocks.map((block) => [block.id, block])),
          nodeById: built.nodeById,
          conversationBlock: built.conversationBlock,
          neighbors: built.neighbors,
          blockRelations: built.blockRelations,
        };
      }, [sessions, workspaces, context, sessionId]);
      const focusPins = React.useMemo(() => (focus === null ? [] : store.list(focus)), [focus, revision]);
      const tagModel = React.useMemo(() => {
        if (focus === null) return null;
        const built = buildTagBlocks(focusPins);
        const colors = assignBlockColors(built.blocks.map((block) => block.id), new Set([MAP_TAG_UNTAGGED]));
        const blocks = built.blocks.map((block, index) => ({ ...block, color: colors[index] }));
        return {
          ...built,
          blocks,
          blocksById: new Map(blocks.map((block) => [block.id, block])),
        };
      }, [focus, focusPins]);

      const mode = focus === null ? 'projects' : 'tags';
      const layerKey = focus === null ? 'projects' : `tags:${focus}`;
      const pageSize = mode === 'projects' ? MAP_PAGE_PROJECTS : MAP_PAGE_TAGS;
      const layerBlocks = focus === null ? projectModel.blocks : (tagModel?.blocks ?? []);
      const focusTitle = focus === null ? '' : (readSessionTitle(context, focus) || projectModel.nodeById.get(focus)?.title || '这个对话');
      const layerBlockById = (blockId) => (focus === null ? projectModel.blocksById.get(blockId) : tagModel?.blocksById.get(blockId));
      const offsetKeyFor = (blockId) => `${layerKey}|${blockId}`;
      const blockTotal = (blockId) => {
        const block = layerBlockById(blockId);
        if (!block) return 0;
        return mode === 'projects' ? block.conversations.length : block.pinIds.length;
      };
      const shownFor = (blockId) => {
        const total = blockTotal(blockId);
        return Math.min(total, shown[mode]?.[blockId] ?? pageSize);
      };

      function focusExists(target) {
        if (!target) return false;
        const current = domRef.current;
        if (target.kind === 'conversation') return current.convCards.has(target.id);
        if (target.kind === 'project' || target.kind === 'tag') return current.blocks.has(target.id);
        if (target.kind === 'pin') return Boolean(current.pinCards.get(target.id)?.get(target.tag));
        return false;
      }

      function applyView() {
        const element = worldRef.current;
        if (!element) return;
        const current = viewRef.current;
        element.style.transform = `translate(${current.x}px, ${current.y}px) scale(${current.k})`;
      }

      function applyOffsets() {
        if (dragRef.current) return;
        const host = blocksHostRef.current;
        if (!host) return;
        for (const element of host.querySelectorAll('[data-map-block]')) {
          const id = element.getAttribute('data-map-block');
          const offset = offsetsRef.current.get(offsetKeyFor(id));
          element.style.transform = offset ? `translate(${offset.x}px, ${offset.y}px)` : '';
        }
      }

      /**
       * Fold/expand and page expansion change a block's height; an old drop offset that
       * was clear yesterday can then sit on a neighbour. Re-run the same drop rule for
       * existing offsets against the current layout (DOM order wins; blocks without an
       * offset never move). No offsets means no work on ordinary renders.
       */
      function settleOffsetsAfterLayout() {
        const host = blocksHostRef.current;
        if (!host) return;
        const elements = [...host.querySelectorAll('[data-map-block]')];
        if (elements.length < 2) return;
        const boxes = elements.map((element) => ({
          element,
          id: element.getAttribute('data-map-block'),
          x: element.offsetLeft,
          y: element.offsetTop,
          width: element.offsetWidth,
          height: element.offsetHeight,
        }));
        for (const box of boxes) {
          const committed = offsetsRef.current.get(offsetKeyFor(box.id));
          if (!committed || (Math.abs(committed.x) < 0.01 && Math.abs(committed.y) < 0.01)) continue;
          const obstacles = [];
          for (const other of boxes) {
            if (other === box) continue;
            const otherOffset = offsetsRef.current.get(offsetKeyFor(other.id)) || { x: 0, y: 0 };
            obstacles.push({
              x: other.x + otherOffset.x,
              y: other.y + otherOffset.y,
              width: other.width,
              height: other.height,
            });
          }
          const settled = settleBlockPosition(
            { x: box.x + committed.x, y: box.y + committed.y },
            { width: box.width, height: box.height },
            obstacles,
          );
          if (settled) {
            const next = { x: settled.x - box.x, y: settled.y - box.y };
            if (Math.abs(next.x - committed.x) > 0.5 || Math.abs(next.y - committed.y) > 0.5) {
              offsetsRef.current.set(offsetKeyFor(box.id), next);
            }
          } else {
            const fallback = settleBlockPosition(
              { x: box.x, y: box.y },
              { width: box.width, height: box.height },
              obstacles,
            );
            if (fallback) offsetsRef.current.set(offsetKeyFor(box.id), { x: fallback.x - box.x, y: fallback.y - box.y });
          }
        }
      }

      function clearHoverTimers() {
        window.clearTimeout(hoverTimerRef.current);
        window.clearTimeout(hoverClearTimerRef.current);
        hoverTimerRef.current = 0;
        hoverClearTimerRef.current = 0;
        pendingHoverRef.current = null;
      }

      function pointerStillOnFocus(point, target) {
        if (!point || typeof document === 'undefined' || typeof document.elementFromPoint !== 'function') return false;
        try {
          const under = document.elementFromPoint(point.x, point.y);
          const element = under && typeof under.closest === 'function' ? under.closest('[data-map-hover-kind]') : null;
          const hovered = element ? mapReadFocus(element, 'hover') : null;
          return Boolean(hovered && sameMapFocus(hovered, target));
        } catch {
          return false;
        }
      }

      function scheduleHoverClear(target, point) {
        window.clearTimeout(hoverClearTimerRef.current);
        hoverClearTimerRef.current = window.setTimeout(() => {
          hoverClearTimerRef.current = 0;
          const current = hoverRef.current;
          if (!current || !sameMapFocus(current, target)) return;
          // A class/style change can make the browser report a pointerout even though the
          // pointer never moved. Re-check the actual point before dropping the highlight:
          // otherwise the map fades out and back in on its own.
          if (pointerStillOnFocus(point, current)) return;
          hoverRef.current = null;
          apiRef.current?.refreshOverlay();
        }, MAP_HOVER_CLEAR_DELAY);
      }

      function hidePopover() {
        popRef.current?.classList.remove('is-show');
      }

      // Hover is imperative, so a React commit, a host data refresh or a pointer event can
      // call refreshOverlay again while the same focus is still active. Clearing every
      // highlight class first made CSS opacity transitions restart — the whole map flashed.
      // Record the classes this pass wants and prune only the leftovers instead.
      const overlayKeep = {
        related: new WeakSet(),
        source: new WeakSet(),
        lit: new WeakSet(),
        dim: new WeakSet(),
      };

      function resetOverlayKeep() {
        overlayKeep.related = new WeakSet();
        overlayKeep.source = new WeakSet();
        overlayKeep.lit = new WeakSet();
        overlayKeep.dim = new WeakSet();
      }

      function markOverlay(element, kind) {
        if (!element) return;
        const keep = overlayKeep[kind];
        if (!keep) return;
        keep.add(element);
        element.classList.add(`is-${kind}`);
      }

      function pruneOverlayClasses(host) {
        if (!host) return;
        for (const element of host.querySelectorAll('.dsh-pins-map-block')) {
          if (!overlayKeep.related.has(element)) element.classList.remove('is-related');
        }
        for (const element of host.querySelectorAll('.dsh-pins-map-conv-card, .dsh-pins-map-pin-card')) {
          if (!overlayKeep.source.has(element)) element.classList.remove('is-source');
          if (!overlayKeep.lit.has(element)) element.classList.remove('is-lit');
          if (!overlayKeep.dim.has(element)) element.classList.remove('is-dim');
        }
      }

      function setBridgeFocus(element, target) {
        if (!element || !target) return;
        element.setAttribute('data-map-hover-kind', target.kind);
        element.setAttribute('data-map-hover-id', target.id);
        if (target.tag !== undefined) element.setAttribute('data-map-hover-tag', target.tag);
        else element.removeAttribute('data-map-hover-tag');
      }

      function clearBridgeFocus(element) {
        element?.removeAttribute('data-map-hover-kind');
        element?.removeAttribute('data-map-hover-id');
        element?.removeAttribute('data-map-hover-tag');
      }

      function clearOverlayDom() {
        const host = blocksHostRef.current;
        const edge = edgeRef.current;
        if (edge) edge.innerHTML = '';
        if (!host) return;
        for (const element of host.querySelectorAll('.dsh-pins-map-port')) {
          element.hidden = true;
          element.textContent = '';
          element.removeAttribute('title');
          clearBridgeFocus(element);
        }
        for (const element of host.querySelectorAll('.dsh-pins-map-load-more')) {
          element.classList.remove('is-port');
          element.removeAttribute('title');
          clearBridgeFocus(element);
          const label = element.querySelector('.dsh-pins-map-load-port');
          if (label) {
            label.hidden = true;
            label.textContent = '';
          }
        }
      }

      function showHiddenEndpoint(blockId, sourceFocus, options) {
        const blockEl = domRef.current.blocks.get(blockId);
        if (!blockEl) return null;
        const loadMore = blockEl.classList.contains('is-folded') ? null : blockEl.querySelector('.dsh-pins-map-load-more');
        if (loadMore) {
          loadMore.classList.add('is-port');
          loadMore.title = options.title;
          setBridgeFocus(loadMore, sourceFocus);
          const label = loadMore.querySelector('.dsh-pins-map-load-port');
          if (label) {
            label.hidden = false;
            label.textContent = options.loadText;
          }
          return loadMore;
        }
        const port = blockEl.querySelector('.dsh-pins-map-port');
        if (!port) return null;
        port.hidden = false;
        port.textContent = options.portText;
        port.title = options.title;
        setBridgeFocus(port, sourceFocus);
        return port;
      }

      function drawBaseLines(geo) {
        const edge = edgeRef.current;
        if (!edge || lineMode === 'off' || !geo.worldRect) return;
        const rectOf = (element) => mapLocalRect(element, geo.worldRect, geo.k);
        if (mode === 'projects') {
          if (lineMode === 'block') {
            const indexOf = new Map(projectModel.blocks.map((block, index) => [block.id, index]));
            for (const block of projectModel.blocks) {
              const relations = projectModel.blockRelations.get(block.id);
              if (!relations) continue;
              const fromEl = domRef.current.blocks.get(block.id)?.querySelector('.dsh-pins-map-block-head');
              for (const [otherId, weight] of relations) {
                if ((indexOf.get(otherId) ?? -1) <= indexOf.get(block.id)) continue;
                const toEl = domRef.current.blocks.get(otherId)?.querySelector('.dsh-pins-map-block-head');
                mapDrawEdge(edge, rectOf(fromEl), rectOf(toEl), { cls: 'base', width: 1 + Math.min(2, weight * 0.3) });
              }
            }
          } else {
            for (const item of projectModel.graph.edges) {
              const a = rectOf(domRef.current.convCards.get(String(item.a)));
              const b = rectOf(domRef.current.convCards.get(String(item.b)));
              if (!a || !b) continue;
              mapDrawEdge(edge, a, b, { cls: 'base', width: 1 + Math.min(2.2, (Number(item.weight) || 1) * 0.45) });
            }
          }
          return;
        }
        if (!tagModel) return;
        if (lineMode === 'block') {
          const indexOf = new Map(tagModel.blocks.map((block, index) => [block.id, index]));
          for (const block of tagModel.blocks) {
            const relations = tagModel.relations.get(block.id);
            if (!relations) continue;
            const fromEl = domRef.current.blocks.get(block.id)?.querySelector('.dsh-pins-map-block-head');
            for (const [otherId, count] of relations) {
              if ((indexOf.get(otherId) ?? -1) <= indexOf.get(block.id)) continue;
              const toEl = domRef.current.blocks.get(otherId)?.querySelector('.dsh-pins-map-block-head');
              mapDrawEdge(edge, rectOf(fromEl), rectOf(toEl), { cls: 'base', width: 1 + Math.min(2, count * 0.22) });
            }
          }
          return;
        }
        for (const [pinId, keys] of tagModel.copies) {
          const visible = [];
          for (const key of keys) {
            const element = domRef.current.pinCards.get(pinId)?.get(key);
            if (element) visible.push(element);
          }
          if (visible.length < 2) continue;
          const first = rectOf(visible[0]);
          for (let index = 1; index < visible.length; index += 1) {
            mapDrawEdge(edge, first, rectOf(visible[index]), { cls: 'base', width: 1.2 });
          }
        }
      }

      function applyConversationActive(active, geo) {
        const convId = active.id;
        const sourceEl = domRef.current.convCards.get(convId);
        const sourceBlock = projectModel.conversationBlock.get(convId);
        if (!sourceEl || !sourceBlock) return false;
        const neighbors = projectModel.neighbors.get(convId) || new Map();
        const relatedBlocks = new Set([sourceBlock]);
        const lit = new Set([convId]);
        const hiddenByBlock = new Map();
        const targets = [];
        for (const [otherId, weight] of neighbors) {
          const targetEl = domRef.current.convCards.get(otherId);
          const targetBlock = projectModel.conversationBlock.get(otherId);
          if (targetEl) {
            lit.add(otherId);
            if (targetBlock) relatedBlocks.add(targetBlock);
            targets.push({ el: targetEl, weight });
          } else if (targetBlock) {
            relatedBlocks.add(targetBlock);
            if (!hiddenByBlock.has(targetBlock)) hiddenByBlock.set(targetBlock, { names: [], count: 0, weight: 0 });
            const row = hiddenByBlock.get(targetBlock);
            row.names.push(projectModel.nodeById.get(otherId)?.title || '未命名对话');
            row.count += 1;
            row.weight += weight;
          }
        }
        for (const blockId of relatedBlocks) markOverlay(domRef.current.blocks.get(blockId), 'related');
        markOverlay(sourceEl, 'source');
        if (neighbors.size > 0) {
          for (const element of blocksHostRef.current?.querySelectorAll('.dsh-pins-map-conv-card') ?? []) {
            const id = element.getAttribute('data-map-conv');
            if (id === convId) continue;
            if (lit.has(id)) markOverlay(element, 'lit');
            else markOverlay(element, 'dim');
          }
        }
        const color = domRef.current.colors.get(sourceBlock) || MAP_BLOCK_PALETTE[0];
        const rectOf = (element) => mapLocalRect(element, geo.worldRect, geo.k);
        for (const target of targets) {
          mapDrawEdge(edgeRef.current, rectOf(sourceEl), rectOf(target.el), {
            cls: 'active', color, width: 1.5 + Math.min(2.4, target.weight * 0.5), dot: true,
          });
        }
        for (const [blockId, row] of hiddenByBlock) {
          const endpoint = showHiddenEndpoint(blockId, active, {
            title: `隐藏关联：${row.names.join('、')}（点击展开）`,
            loadText: ` · ${row.count} 个隐藏关联`,
            portText: `隐藏 ${row.count}`,
          });
          if (endpoint) {
            mapDrawEdge(edgeRef.current, rectOf(sourceEl), rectOf(endpoint), {
              cls: 'active', color, width: 1.5 + Math.min(2.4, row.weight * 0.5), dot: true,
            });
          }
        }
        return neighbors.size > 0;
      }

      function applyProjectActive(active, geo) {
        const blockEl = domRef.current.blocks.get(active.id);
        if (!blockEl) return false;
        const relations = projectModel.blockRelations.get(active.id);
        if (!relations || relations.size === 0) {
          markOverlay(blockEl, 'related');
          return false;
        }
        const related = new Set([active.id, ...relations.keys()]);
        for (const blockId of related) markOverlay(domRef.current.blocks.get(blockId), 'related');
        const color = domRef.current.colors.get(active.id) || MAP_BLOCK_PALETTE[0];
        const fromEl = blockEl.querySelector('.dsh-pins-map-block-head');
        const rectOf = (element) => mapLocalRect(element, geo.worldRect, geo.k);
        for (const [otherId, weight] of relations) {
          const toEl = domRef.current.blocks.get(otherId)?.querySelector('.dsh-pins-map-block-head');
          mapDrawEdge(edgeRef.current, rectOf(fromEl), rectOf(toEl), {
            cls: 'active', color, width: 1.5 + Math.min(2.4, weight * 0.4), label: `${weight} 条总结`, dot: true,
          });
        }
        return true;
      }

      function applyTagActive(active, geo) {
        const blockEl = domRef.current.blocks.get(active.id);
        if (!blockEl || !tagModel) return false;
        const relations = tagModel.relations.get(active.id);
        if (!relations || relations.size === 0) {
          markOverlay(blockEl, 'related');
          return false;
        }
        const related = new Set([active.id, ...relations.keys()]);
        for (const blockId of related) markOverlay(domRef.current.blocks.get(blockId), 'related');
        const color = domRef.current.colors.get(active.id) || MAP_BLOCK_PALETTE[0];
        const fromEl = blockEl.querySelector('.dsh-pins-map-block-head');
        const rectOf = (element) => mapLocalRect(element, geo.worldRect, geo.k);
        for (const [otherId, count] of relations) {
          const toEl = domRef.current.blocks.get(otherId)?.querySelector('.dsh-pins-map-block-head');
          mapDrawEdge(edgeRef.current, rectOf(fromEl), rectOf(toEl), {
            cls: 'active', color, width: 1.5 + Math.min(2.4, count * 0.22), label: `共享 ${count} 条`, dot: true,
          });
        }
        return true;
      }

      function applyPinActive(active, geo) {
        const pinId = active.id;
        const sourceTag = active.tag;
        if (!tagModel) return false;
        const copies = tagModel.copies.get(pinId) || [];
        const sourceEl = domRef.current.pinCards.get(pinId)?.get(sourceTag);
        if (!sourceEl) return false;
        const relatedBlocks = new Set(copies);
        for (const blockId of relatedBlocks) markOverlay(domRef.current.blocks.get(blockId), 'related');
        markOverlay(sourceEl, 'source');
        const visible = [];
        const hidden = [];
        for (const key of copies) {
          if (key === sourceTag) continue;
          const element = domRef.current.pinCards.get(pinId)?.get(key);
          if (element) visible.push({ key, el: element });
          else hidden.push(key);
        }
        const hasOther = visible.length > 0 || hidden.length > 0;
        if (hasOther) {
          const visibleKeys = new Set(visible.map((item) => item.key));
          for (const element of blocksHostRef.current?.querySelectorAll('.dsh-pins-map-pin-card') ?? []) {
            const id = element.getAttribute('data-map-pin');
            const tag = element.getAttribute('data-map-tag');
            if (id === pinId) {
              if (tag === sourceTag) continue;
              if (visibleKeys.has(tag)) markOverlay(element, 'lit');
              else markOverlay(element, 'dim');
            } else {
              markOverlay(element, 'dim');
            }
          }
        }
        const color = domRef.current.colors.get(sourceTag) || MAP_BLOCK_PALETTE[0];
        const rectOf = (element) => mapLocalRect(element, geo.worldRect, geo.k);
        const sourceRect = rectOf(sourceEl);
        for (const item of visible) {
          mapDrawEdge(edgeRef.current, sourceRect, rectOf(item.el), { cls: 'active', color, width: 1.8, dot: true });
        }
        for (const blockId of hidden) {
          const block = tagModel.blocksById.get(blockId);
          const endpoint = showHiddenEndpoint(blockId, active, {
            title: `同一片段在 ${block?.label || blockId} 中还有一份（点击展开）`,
            loadText: ' · 同源 1',
            portText: '同源 1',
          });
          if (endpoint) {
            mapDrawEdge(edgeRef.current, sourceRect, rectOf(endpoint), { cls: 'active', color, width: 1.8, dot: true });
          }
        }
        return hasOther;
      }

      function applyActiveFocus(active, geo) {
        if (active.kind === 'conversation') return applyConversationActive(active, geo);
        if (active.kind === 'project') return applyProjectActive(active, geo);
        if (active.kind === 'tag') return applyTagActive(active, geo);
        if (active.kind === 'pin') return applyPinActive(active, geo);
        return false;
      }

      function updatePopover(hoverFocus) {
        const pop = popRef.current;
        const body = bodyRef.current;
        if (!pop || !body) return;
        if (!hoverFocus || hoverFocus.kind !== 'pin' || dragRef.current || !tagModel) {
          pop.classList.remove('is-show');
          return;
        }
        const pin = tagModel.pinById.get(hoverFocus.id);
        const element = domRef.current.pinCards.get(hoverFocus.id)?.get(hoverFocus.tag);
        if (!pin || !element) {
          pop.classList.remove('is-show');
          return;
        }
        const key = mapFocusKey(hoverFocus);
        if (pop.getAttribute('data-focus') !== key || pop.childElementCount === 0) {
          pop.setAttribute('data-focus', key);
          while (pop.firstChild) pop.removeChild(pop.firstChild);
          const title = document.createElement('b');
          const text = String(pin.text ?? pin.anchor?.rawQuote ?? '');
          title.textContent = text.replace(/\s+/g, ' ').trim().slice(0, 120) || '（无正文）';
          const meta = document.createElement('div');
          meta.className = 'dsh-pins-map-pop-meta';
          const tags = [];
          const seen = new Set();
          for (const raw of Array.isArray(pin.tags) ? pin.tags : []) {
            const tag = normalizeTag(raw);
            if (tag === '' || seen.has(tag)) continue;
            seen.add(tag);
            tags.push(tag);
          }
          if (tags.length === 0) {
            const span = document.createElement('span');
            span.textContent = '无标签';
            meta.appendChild(span);
          } else {
            for (const tag of tags.slice(0, 6)) {
              const span = document.createElement('span');
              span.textContent = `#${tag}`;
              meta.appendChild(span);
            }
          }
          if (pin.anchor?.block && pin.anchor.block !== 'prose') {
            const span = document.createElement('span');
            span.textContent = String(pin.anchor.block);
            meta.appendChild(span);
          }
          const hint = document.createElement('div');
          hint.className = 'dsh-pins-map-pop-hint';
          hint.textContent = '点击跳到原文';
          pop.appendChild(title);
          pop.appendChild(meta);
          pop.appendChild(hint);
        }
        const bodyRect = body.getBoundingClientRect();
        const rect = element.getBoundingClientRect();
        const width = 280;
        let left = rect.right - bodyRect.left + 12;
        if (left + width > body.clientWidth - 8) left = Math.max(8, rect.left - bodyRect.left - width - 12);
        let top = rect.top - bodyRect.top;
        top = Math.max(8, Math.min(top, Math.max(8, body.clientHeight - 150)));
        pop.style.left = `${left}px`;
        pop.style.top = `${top}px`;
        pop.classList.add('is-show');
      }

      function refreshOverlay(options) {
        const host = blocksHostRef.current;
        const edge = edgeRef.current;
        let hoverFocus = hoverRef.current;
        if (hoverFocus && !focusExists(hoverFocus)) {
          hoverFocus = null;
          hoverRef.current = null;
          pendingHoverRef.current = null;
        }
        if (pinnedRef.current && !focusExists(pinnedRef.current)) {
          pinnedRef.current = null;
          setPinned(null);
        }
        const activePinned = pinnedRef.current;
        clearOverlayDom();
        if (!host || !edge) return;
        resetOverlayKeep();
        const geo = { worldRect: worldRef.current?.getBoundingClientRect() ?? null, k: viewRef.current.k || 1 };
        if (!options?.skipBase) drawBaseLines(geo);
        for (const element of host.querySelectorAll('[data-map-pin-kind]')) {
          const focus = mapReadFocus(element, 'pin');
          const on = Boolean(activePinned && focus && sameMapFocus(focus, activePinned));
          element.classList.toggle('is-pinned', on);
          element.setAttribute('aria-pressed', on ? 'true' : 'false');
        }
        const active = hoverFocus || activePinned;
        let hasRelations = false;
        if (active) hasRelations = applyActiveFocus(active, geo);
        if (hasRelations) {
          host.classList.add('has-active');
          edge.classList.add('has-active');
        } else {
          host.classList.remove('has-active');
          edge.classList.remove('has-active');
        }
        pruneOverlayClasses(host);
        updatePopover(hoverFocus);
      }

      function hideDragNeighborTransforms(state) {
        for (const neighbor of state.neighbors) {
          neighbor.el.style.transform = `translate(${neighbor.baseX}px, ${neighbor.baseY}px)`;
        }
      }

      function finishDrag(state) {
        if (dragRef.current !== state) return;
        if (state.frame) {
          window.cancelAnimationFrame(state.frame);
          state.frame = 0;
        }
        state.blockEl.style.transform = `translate(${state.x}px, ${state.y}px)`;
        offsetsRef.current.set(state.offsetKey, { x: state.x, y: state.y });
        hideDragNeighborTransforms(state);
        state.blockEl.classList.remove('is-dragging');
        dragRef.current = null;
        hoverRef.current = null;
        clearHoverTimers();
        refreshOverlay();
      }

      function finishDragNow() {
        const state = dragRef.current;
        if (!state) return;
        state.x = state.targetX;
        state.y = state.targetY;
        finishDrag(state);
      }

      function scheduleDragFrame(state) {
        if (state.frame !== 0) return;
        state.frame = window.requestAnimationFrame((now) => frameDrag(state, now));
      }

      function frameDrag(state, now) {
        state.frame = 0;
        if (dragRef.current !== state) return;
        const raw = state.lastTime > 0 ? now - state.lastTime : 16.667;
        const dt = Math.min(32, Math.max(8, raw)) / 16.667;
        state.lastTime = now;
        state.frames += 1;
        if (state.settling && state.frames > 240) {
          state.x = state.targetX;
          state.y = state.targetY;
          finishDrag(state);
          return;
        }
        const next = springStep(
          { x: state.x, y: state.y, vx: state.vx, vy: state.vy },
          { x: state.targetX, y: state.targetY },
          dt,
        );
        state.x = next.x;
        state.y = next.y;
        state.vx = next.vx;
        state.vy = next.vy;
        if (state.settling && state.neighborScale > 0) {
          state.neighborScale = state.neighborScale <= 0.02 ? 0 : state.neighborScale * 0.82;
        }
        state.blockEl.style.transform = `translate(${state.x}px, ${state.y}px)`;
        const dragDistance = Math.hypot(state.x - state.baseX, state.y - state.baseY);
        for (const neighbor of state.neighbors) {
          const shift = neighborDisplacement(neighbor.dirX, neighbor.dirY, {
            dragDistance,
            scale: state.neighborScale,
          });
          neighbor.el.style.transform = `translate(${neighbor.baseX + shift.dx}px, ${neighbor.baseY + shift.dy}px)`;
        }
        refreshOverlay({ skipBase: true });
        const stillMoving = !next.done || (state.settling && state.neighborScale > 0);
        if (stillMoving) scheduleDragFrame(state);
        else if (state.settling) finishDrag(state);
      }

      /**
       * Resolve the drop target against the committed (resting) positions of every other
       * block. Reader only: offsetsRef is not mutated until the spring actually finishes.
       */
      function resolveBlockDrop(state) {
        const host = blocksHostRef.current;
        const base = state.baseRect;
        if (!host || !base || base.width <= 0 || base.height <= 0) return;
        const obstacles = [];
        for (const element of host.querySelectorAll('[data-map-block]')) {
          if (element === state.blockEl) continue;
          const id = element.getAttribute('data-map-block');
          const offset = offsetsRef.current.get(offsetKeyFor(id)) || { x: 0, y: 0 };
          obstacles.push({
            x: element.offsetLeft + offset.x,
            y: element.offsetTop + offset.y,
            width: element.offsetWidth,
            height: element.offsetHeight,
          });
        }
        const settled = settleBlockPosition(
          { x: base.x + state.targetX, y: base.y + state.targetY },
          { width: base.width, height: base.height },
          obstacles,
        );
        if (settled) {
          state.targetX = settled.x - base.x;
          state.targetY = settled.y - base.y;
          return;
        }
        // No clear spot near the pointer: spring back to the last committed offset instead
        // of accepting a drop that visibly overlaps another block.
        const committed = offsetsRef.current.get(state.offsetKey) || { x: 0, y: 0 };
        state.targetX = committed.x;
        state.targetY = committed.y;
      }

      function startBlockDrag(event, head) {
        const blockEl = head.closest('[data-map-block]');
        if (!blockEl) return;
        const blockId = blockEl.getAttribute('data-map-block');
        const base = offsetsRef.current.get(offsetKeyFor(blockId)) || { x: 0, y: 0 };
        const baseRect = {
          x: blockEl.offsetLeft,
          y: blockEl.offsetTop,
          width: blockEl.offsetWidth,
          height: blockEl.offsetHeight,
        };
        const blockFocus = { kind: mode === 'projects' ? 'project' : 'tag', id: blockId };
        const relations = mode === 'projects' ? projectModel.blockRelations.get(blockId) : tagModel?.relations.get(blockId);
        const sourceCenter = mapClientCenter(blockEl);
        const neighbors = [];
        if (relations && sourceCenter) {
          for (const otherId of relations.keys()) {
            const element = domRef.current.blocks.get(otherId);
            const otherCenter = mapClientCenter(element);
            if (!element || !otherCenter) continue;
            const otherOffset = offsetsRef.current.get(offsetKeyFor(otherId)) || { x: 0, y: 0 };
            neighbors.push({
              el: element,
              baseX: otherOffset.x,
              baseY: otherOffset.y,
              dirX: otherCenter.x - sourceCenter.x,
              dirY: otherCenter.y - sourceCenter.y,
            });
          }
        }
        const state = {
          blockId,
          blockEl,
          blockFocus,
          offsetKey: offsetKeyFor(blockId),
          baseRect,
          pointerId: event.pointerId,
          startX: event.clientX,
          startY: event.clientY,
          baseX: base.x,
          baseY: base.y,
          x: base.x,
          y: base.y,
          targetX: base.x,
          targetY: base.y,
          vx: 0,
          vy: 0,
          lastTime: 0,
          frames: 0,
          frame: 0,
          settling: false,
          moved: false,
          neighbors,
          neighborScale: 1,
          reduced: mapReducedMotion(),
        };
        dragRef.current = state;
        try {
          head.setPointerCapture?.(event.pointerId);
        } catch {
          /* pointer capture is best-effort */
        }
        const move = (ev) => {
          if (ev.pointerId !== state.pointerId) return;
          const dx = ev.clientX - state.startX;
          const dy = ev.clientY - state.startY;
          if (!state.moved) {
            if (Math.abs(dx) + Math.abs(dy) <= 3) return;
            state.moved = true;
            blockEl.classList.add('is-dragging');
            clearHoverTimers();
            hoverRef.current = blockFocus;
            pendingHoverRef.current = null;
            refreshOverlay({ skipBase: true });
          }
          const k = viewRef.current.k || 1;
          state.targetX = state.baseX + dx / k;
          state.targetY = state.baseY + dy / k;
          if (state.reduced) {
            state.x = state.targetX;
            state.y = state.targetY;
            blockEl.style.transform = `translate(${state.x}px, ${state.y}px)`;
            refreshOverlay({ skipBase: true });
            return;
          }
          scheduleDragFrame(state);
        };
        const up = (ev) => {
          if (ev.pointerId !== state.pointerId) return;
          detach();
          if (!state.moved) {
            if (dragRef.current === state) dragRef.current = null;
            return;
          }
          suppressHeaderClickRef.current = true;
          window.setTimeout(() => {
            suppressHeaderClickRef.current = false;
          }, 80);
          state.pointerId = -1;
          resolveBlockDrop(state);
          if (state.reduced) {
            state.x = state.targetX;
            state.y = state.targetY;
            finishDrag(state);
            return;
          }
          state.settling = true;
          state.frames = 0;
          scheduleDragFrame(state);
        };
        const detach = () => {
          window.removeEventListener('pointermove', move);
          window.removeEventListener('pointerup', up);
          window.removeEventListener('pointercancel', up);
          if (gestureCleanupRef.current === detach) gestureCleanupRef.current = null;
        };
        gestureCleanupRef.current = detach;
        window.addEventListener('pointermove', move);
        window.addEventListener('pointerup', up);
        window.addEventListener('pointercancel', up);
      }

      function startPan(event) {
        const body = bodyRef.current;
        if (!body) return;
        clearHoverTimers();
        hoverRef.current = null;
        refreshOverlay();
        const startX = event.clientX;
        const startY = event.clientY;
        const base = { ...viewRef.current };
        let moved = false;
        let frame = 0;
        let nextX = base.x;
        let nextY = base.y;
        const pointerId = event.pointerId;
        body.setAttribute('data-dragging', '');
        try {
          body.setPointerCapture?.(event.pointerId);
        } catch {
          /* pointer capture is best-effort */
        }
        const move = (ev) => {
          if (ev.pointerId !== pointerId) return;
          const dx = ev.clientX - startX;
          const dy = ev.clientY - startY;
          if (!moved && Math.abs(dx) + Math.abs(dy) <= 3) return;
          moved = true;
          nextX = base.x + dx;
          nextY = base.y + dy;
          if (frame === 0) {
            frame = window.requestAnimationFrame(() => {
              frame = 0;
              const world = worldRef.current;
              if (world) world.style.transform = `translate(${nextX}px, ${nextY}px) scale(${base.k})`;
              hidePopover();
            });
          }
        };
        const finish = (ev) => {
          if (ev && ev.pointerId !== undefined && ev.pointerId !== pointerId) return;
          detach();
          if (frame) {
            window.cancelAnimationFrame(frame);
            frame = 0;
          }
          body.removeAttribute('data-dragging');
          if (moved) {
            const finalX = base.x + (ev.clientX - startX);
            const finalY = base.y + (ev.clientY - startY);
            viewRef.current = { k: base.k, x: finalX, y: finalY };
            applyView();
            hidePopover();
            return;
          }
          // A click on empty space: first dismiss a pinned relation; otherwise leave a
          // drill-down layer, as the map always did.
          if (pinnedRef.current) {
            pinnedRef.current = null;
            setPinned(null);
            refreshOverlay();
          } else if (focus !== null) {
            clearHoverTimers();
            hoverRef.current = null;
            resetTagPaging();
            setFocus(null);
          }
        };
        const detach = () => {
          window.removeEventListener('pointermove', move);
          window.removeEventListener('pointerup', finish);
          window.removeEventListener('pointercancel', finish);
          if (gestureCleanupRef.current === detach) gestureCleanupRef.current = null;
        };
        gestureCleanupRef.current = detach;
        window.addEventListener('pointermove', move);
        window.addEventListener('pointerup', finish);
        window.addEventListener('pointercancel', finish);
      }

      function fitView() {
        finishDragNow();
        const body = bodyRef.current;
        const host = blocksHostRef.current;
        const world = worldRef.current;
        if (!body || !host || !world) return;
        const blocks = [...host.querySelectorAll('[data-map-block]')];
        if (blocks.length === 0) return;
        const worldRect = world.getBoundingClientRect();
        const k0 = viewRef.current.k || 1;
        let minX = Infinity;
        let minY = Infinity;
        let maxX = -Infinity;
        let maxY = -Infinity;
        for (const element of blocks) {
          const rect = element.getBoundingClientRect();
          const x = (rect.left - worldRect.left) / k0;
          const y = (rect.top - worldRect.top) / k0;
          const w = rect.width / k0;
          const h = rect.height / k0;
          if (x < minX) minX = x;
          if (y < minY) minY = y;
          if (x + w > maxX) maxX = x + w;
          if (y + h > maxY) maxY = y + h;
        }
        const vw = body.clientWidth;
        const vh = body.clientHeight;
        const padX = 28;
        const padTop = 24;
        const padBottom = 58;
        const availW = Math.max(120, vw - padX * 2);
        const availH = Math.max(120, vh - padTop - padBottom);
        const bw = Math.max(1, maxX - minX);
        const bh = Math.max(1, maxY - minY);
        // The old 1.05 cap left a wide monitor with large empty side margins. With three
        // columns the grid already uses the width; allow a larger initial scale so cards
        // and type stay readable when the window has room for it.
        let k = Math.min(1.3, availW / bw, availH / bh);
        k = Math.max(0.35, k);
        viewRef.current = {
          k,
          x: padX - minX * k + (availW - bw * k) / 2,
          y: padTop - minY * k + (availH - bh * k) / 2,
        };
        applyView();
        hidePopover();
      }

      const activateChatView = (targetId) => {
        let waited = 0;
        const waitForSwitch = () => {
          let current = '';
          try {
            current = String(context?.get?.('sessions')?.list?.getSnapshot?.()?.current ?? '');
          } catch {
            current = '';
          }
          if (current !== String(targetId) && waited < 120) {
            waited += 1;
            window.requestAnimationFrame(waitForSwitch);
            return;
          }
          let left = 3;
          const activate = () => {
            try {
              const binding = context?.get?.('uiConversation')?.binding?.(targetId) ?? null;
              if (binding && typeof binding.activate === 'function') binding.activate('chat');
            } catch (error) {
              console.warn('[dsh-pins] 切换会话视图失败', error);
            }
            left -= 1;
            if (left > 0) window.requestAnimationFrame(activate);
          };
          activate();
        };
        window.requestAnimationFrame(waitForSwitch);
      };

      const openConversation = (targetId) => {
        if (typeof targetId !== 'string' || targetId === '') return false;
        let service = null;
        try {
          service = context?.get?.('uiWorkspace') ?? null;
        } catch (error) {
          console.error('[dsh-pins] 取 uiWorkspace 失败', error);
        }
        if (!service || typeof service.openSession !== 'function') {
          announceHere('当前宿主没有提供切换对话的接口', 'error');
          return false;
        }
        if (String(targetId) === String(sessionId ?? '')) {
          if (typeof openView === 'function') {
            try {
              openView('chat', '');
            } catch (error) {
              console.warn('[dsh-pins] 切换视图失败', error);
              activateChatView(targetId);
            }
          } else {
            activateChatView(targetId);
          }
          return true;
        }
        service.openSession(targetId);
        pendingChatTarget = String(targetId);
        activateChatView(targetId);
        return true;
      };

      const jumpToPassage = (pin) => {
        if (!pin) return;
        if (!openConversation(focus ?? sessionId ?? '')) return;
        setPending(true);
        window.setTimeout(() => setPending(false), 8000);
        jumpWhenMounted(pin, context, () => setPending(false));
      };

      function togglePin(target) {
        const next = pinnedRef.current && sameMapFocus(pinnedRef.current, target) ? null : target;
        pinnedRef.current = next;
        clearHoverTimers();
        hoverRef.current = null;
        setPinned(next);
        refreshOverlay();
      }

      /** Tag paging/folding belongs to one conversation's drill layer; entering another starts fresh. */
      function resetTagPaging() {
        setShown((previous) => ({ ...previous, tags: {} }));
        setFolded((previous) => ({ ...previous, tags: new Set() }));
      }

      function toggleFoldForBlock(blockEl) {
        if (!blockEl) return;
        const blockId = blockEl.getAttribute('data-map-block');
        if (!blockId) return;
        setFolded((previous) => {
          const next = new Set(previous[mode]);
          if (next.has(blockId)) next.delete(blockId);
          else next.add(blockId);
          return { ...previous, [mode]: next };
        });
        clearHoverTimers();
        hoverRef.current = null;
      }

      function expandBlock(blockId) {
        const total = blockTotal(blockId);
        if (total <= 0) return;
        setShown((previous) => ({ ...previous, [mode]: { ...previous[mode], [blockId]: total } }));
        setFolded((previous) => {
          const next = new Set(previous[mode]);
          next.delete(blockId);
          return { ...previous, [mode]: next };
        });
      }

      function loadMoreBlock(blockId) {
        const total = blockTotal(blockId);
        if (total <= 0) return;
        const current = shownFor(blockId);
        const next = Math.min(total, current + pageSize);
        setShown((previous) => ({ ...previous, [mode]: { ...previous[mode], [blockId]: next } }));
      }

      const projectRelationInfo = (blockId) => {
        const relations = projectModel.blockRelations.get(blockId);
        if (!relations || relations.size === 0) return null;
        let weight = 0;
        const parts = [];
        for (const [otherId, count] of relations) {
          weight += count;
          parts.push(`${projectModel.blocksById.get(otherId)?.title || otherId} ${count} 条`);
        }
        return {
          count: relations.size,
          weight,
          title: `跨项目总结：${parts.join('、')}；共 ${relations.size} 个项目 · ${weight} 条总结；点一下钉住`,
        };
      };

      const convRelationInfo = (convId) => {
        const neighbors = projectModel.neighbors.get(convId);
        if (!neighbors || neighbors.size === 0) return null;
        let weight = 0;
        for (const count of neighbors.values()) weight += count;
        return {
          count: neighbors.size,
          weight,
          title: `${neighbors.size} 个关联对话 · ${weight} 条总结；点一下钉住关系线`,
        };
      };

      const tagRelationInfo = (blockId) => {
        const relations = tagModel?.relations.get(blockId);
        if (!relations || relations.size === 0) return null;
        let weight = 0;
        const parts = [];
        for (const [otherId, count] of relations) {
          weight += count;
          parts.push(`${tagModel.blocksById.get(otherId)?.label || otherId} 共享 ${count} 条`);
        }
        return {
          count: relations.size,
          weight,
          title: `与其它标签共享片段：${parts.join('、')}；点一下钉住`,
        };
      };

      const pinHoverTitle = (pin) => {
        const tags = [];
        const seen = new Set();
        for (const raw of Array.isArray(pin.tags) ? pin.tags : []) {
          const tag = normalizeTag(raw);
          if (tag === '' || seen.has(tag)) continue;
          seen.add(tag);
          tags.push(tag);
        }
        return tags.length > 0 ? `标签：${tags.map((tag) => `#${tag}`).join(' ')}` : '未打标签';
      };

      const renderConversationCard = (conv) => {
        const relation = convRelationInfo(conv.id);
        const current = conv.id === sessionId;
        return h(
          'div',
          {
            key: conv.id,
            className: `dsh-pins-map-conv-card${current ? ' is-current' : ''}`,
            role: 'button',
            tabIndex: 0,
            'data-map-conv': conv.id,
            'aria-label': `${conv.title || '未命名对话'}，${conv.pinCount} 条片段${relation ? `，${relation.count} 个关联对话` : ''}`,
            ...mapFocusAttrs('hover', { kind: 'conversation', id: conv.id }),
          },
          h('div', { className: 'dsh-pins-map-conv-title' }, conv.title || '未命名对话'),
          h(
            'div',
            { className: 'dsh-pins-map-conv-meta' },
            h('span', { className: 'dsh-pins-map-pins-label' }, `${current ? '当前 · ' : ''}${conv.pinCount} 条片段`),
            relation
              ? h(
                  'button',
                  {
                    type: 'button',
                    className: 'dsh-pins-map-badge-btn',
                    title: relation.title,
                    ...mapFocusAttrs('pin', { kind: 'conversation', id: conv.id }),
                  },
                  `↔ ${relation.count}`,
                )
              : null,
          ),
        );
      };

      const renderProjectBlock = (block) => {
        const isFolded = folded.projects.has(block.id);
        const visible = isFolded ? [] : block.conversations.slice(0, shownFor(block.id));
        const hidden = block.conversations.length - visible.length;
        const relation = projectRelationInfo(block.id);
        const hasCurrent = block.conversations.some((conv) => conv.id === sessionId);
        const focus = { kind: 'project', id: block.id };
        return h(
          'section',
          {
            key: block.id,
            className: `dsh-pins-map-block${isFolded ? ' is-folded' : ''}`,
            'data-map-block': block.id,
            'data-map-color': block.color,
            style: { '--dsh-pins-map-color': block.color },
          },
          h(
            'div',
            { className: 'dsh-pins-map-block-head', title: block.path || block.title, ...mapFocusAttrs('hover', focus) },
            h('span', { className: 'dsh-pins-map-color', 'aria-hidden': 'true' }),
            h(
              'div',
              { className: 'dsh-pins-map-block-title-wrap' },
              h(
                'div',
                { className: 'dsh-pins-map-block-title' },
                h('span', { className: 'dsh-pins-map-block-title-text' }, block.title),
                hasCurrent ? h('span', { className: 'dsh-pins-map-current' }, '当前') : null,
              ),
              h(
                'div',
                { className: 'dsh-pins-map-block-meta' },
                `${isFolded ? '已折叠 · ' : ''}${block.conversations.length} 个对话 · ${block.totalPins} 条片段`,
              ),
            ),
            relation
              ? h(
                  'button',
                  {
                    type: 'button',
                    className: 'dsh-pins-map-chip',
                    title: relation.title,
                    ...mapFocusAttrs('pin', focus),
                  },
                  `↔ ${relation.count} 个项目 · ${relation.weight} 条总结`,
                )
              : null,
            h('button', { type: 'button', className: 'dsh-pins-map-port', hidden: true }),
            h(
              'button',
              {
                type: 'button',
                className: 'dsh-pins-map-fold',
                'aria-label': `${isFolded ? '展开' : '折叠'} ${block.title}`,
                title: isFolded ? '展开' : '折叠',
              },
              isFolded ? '▸' : '▾',
            ),
          ),
          isFolded
            ? null
            : h(
                'div',
                { className: 'dsh-pins-map-block-body' },
                h(
                  'div',
                  { className: 'dsh-pins-map-card-grid' },
                  visible.map(renderConversationCard),
                  hidden > 0
                    ? h(
                        'button',
                        { type: 'button', className: 'dsh-pins-map-load-more', 'data-map-more': block.id },
                        h('span', { className: 'dsh-pins-map-load-label' }, `还有 ${hidden} 个对话`),
                        h('span', { className: 'dsh-pins-map-load-port', hidden: true }),
                      )
                    : null,
                ),
              ),
        );
      };

      const renderPinCard = (pin, block) => {
        const copies = tagModel?.copies.get(pin.id) ?? [];
        const text = String(pin.text ?? pin.anchor?.rawQuote ?? '');
        const badge = copies.length > 1
          ? h(
              'button',
              {
                type: 'button',
                className: 'dsh-pins-map-badge-btn',
                title: `同一片段出现在 ${copies.length} 个标签块；点一下钉住同源线`,
                ...mapFocusAttrs('pin', { kind: 'pin', id: pin.id, tag: block.id }),
              },
              `同源 ×${copies.length}`,
            )
          : null;
        return h(
          'div',
          {
            key: pin.id,
            className: 'dsh-pins-map-pin-card',
            role: 'button',
            tabIndex: 0,
            title: pinHoverTitle(pin),
            'data-map-pin': pin.id,
            'data-map-tag': block.id,
            'aria-label': `${text.slice(0, 120) || '（无正文）'}，${block.label}`,
            ...mapFocusAttrs('hover', { kind: 'pin', id: pin.id, tag: block.id }),
          },
          h('div', { className: 'dsh-pins-map-pin-text' }, text),
          h(
            'div',
            { className: 'dsh-pins-map-pin-meta' },
            h('span', { className: 'dsh-pins-map-pin-tag' }, block.label),
            badge,
          ),
        );
      };

      const renderTagBlock = (block) => {
        const isFolded = folded.tags.has(block.id);
        const visibleIds = isFolded ? [] : block.pinIds.slice(0, shownFor(block.id));
        const hidden = block.pinIds.length - visibleIds.length;
        const relation = tagRelationInfo(block.id);
        const focus = { kind: 'tag', id: block.id };
        return h(
          'section',
          {
            key: block.id,
            className: `dsh-pins-map-block${isFolded ? ' is-folded' : ''}`,
            'data-map-block': block.id,
            'data-map-color': block.color,
            style: { '--dsh-pins-map-color': block.color },
          },
          h(
            'div',
            { className: 'dsh-pins-map-block-head', ...mapFocusAttrs('hover', focus) },
            h('span', { className: 'dsh-pins-map-color', 'aria-hidden': 'true' }),
            h(
              'div',
              { className: 'dsh-pins-map-block-title-wrap' },
              h('div', { className: 'dsh-pins-map-block-title' }, h('span', { className: 'dsh-pins-map-block-title-text' }, block.label)),
              h(
                'div',
                { className: 'dsh-pins-map-block-meta' },
                `${isFolded ? '已折叠 · ' : ''}${block.pinIds.length} 条片段`,
              ),
            ),
            relation
              ? h(
                  'button',
                  {
                    type: 'button',
                    className: 'dsh-pins-map-chip',
                    title: relation.title,
                    ...mapFocusAttrs('pin', focus),
                  },
                  `↔ ${relation.count} 个标签`,
                )
              : null,
            h('button', { type: 'button', className: 'dsh-pins-map-port', hidden: true }),
            h(
              'button',
              {
                type: 'button',
                className: 'dsh-pins-map-fold',
                'aria-label': `${isFolded ? '展开' : '折叠'} ${block.label}`,
                title: isFolded ? '展开' : '折叠',
              },
              isFolded ? '▸' : '▾',
            ),
          ),
          isFolded
            ? null
            : h(
                'div',
                { className: 'dsh-pins-map-block-body' },
                h(
                  'div',
                  { className: 'dsh-pins-map-card-grid' },
                  visibleIds.map((pinId) => {
                    const pin = tagModel?.pinById.get(pinId);
                    return pin ? renderPinCard(pin, block) : null;
                  }),
                  hidden > 0
                    ? h(
                        'button',
                        { type: 'button', className: 'dsh-pins-map-load-more', 'data-map-more': block.id },
                        h('span', { className: 'dsh-pins-map-load-label' }, `还有 ${hidden} 条片段`),
                        h('span', { className: 'dsh-pins-map-load-port', hidden: true }),
                      )
                    : null,
                ),
              ),
        );
      };

      apiRef.current = {
        pointerOver(event) {
          if (dragRef.current) return;
          const target = event.target instanceof Element ? event.target : null;
          const element = target?.closest?.('[data-map-hover-kind]');
          if (!element) return;
          const focus = mapReadFocus(element, 'hover');
          if (!focus) return;
          // Re-entering the active card cancels a pending leave, but entering another
          // card must not cancel the old hover's fallback: if the new card never
          // matures (the pointer keeps moving), the old highlight still has to go.
          if (sameMapFocus(focus, hoverRef.current)) {
            pendingHoverRef.current = null;
            window.clearTimeout(hoverTimerRef.current);
            hoverTimerRef.current = 0;
            window.clearTimeout(hoverClearTimerRef.current);
            hoverClearTimerRef.current = 0;
            return;
          }
          if (sameMapFocus(focus, pendingHoverRef.current)) return;
          pendingHoverRef.current = focus;
          window.clearTimeout(hoverTimerRef.current);
          hoverTimerRef.current = window.setTimeout(() => {
            const api = apiRef.current;
            if (!api) return;
            api.activateHover(focus);
          }, MAP_HOVER_DELAY);
        },
        activateHover(focus) {
          if (dragRef.current) return;
          pendingHoverRef.current = null;
          if (sameMapFocus(focus, hoverRef.current) || !focusExists(focus)) return;
          hoverRef.current = focus;
          refreshOverlay();
        },
        pointerOut(event) {
          if (dragRef.current) return;
          const target = event.target instanceof Element ? event.target : null;
          const element = target?.closest?.('[data-map-hover-kind]');
          if (!element) return;
          const focus = mapReadFocus(element, 'hover');
          if (!focus) return;
          const toElement = event.relatedTarget instanceof Element ? event.relatedTarget.closest?.('[data-map-hover-kind]') : null;
          const toFocus = toElement ? mapReadFocus(toElement, 'hover') : null;
          if (toFocus && sameMapFocus(toFocus, focus)) return;
          if (sameMapFocus(pendingHoverRef.current, focus)) {
            pendingHoverRef.current = null;
            window.clearTimeout(hoverTimerRef.current);
            hoverTimerRef.current = 0;
          }
          // Leaving to another focus also arms a fallback for the old one. The new focus
          // only becomes active after MAP_HOVER_DELAY; if it never does (the pointer moved
          // on) the fallback still clears the old mask instead of waiting for a click.
          if (sameMapFocus(hoverRef.current, focus)) scheduleHoverClear(focus, { x: event.clientX, y: event.clientY });
        },
        pointerMove(event) {
          if (dragRef.current) return;
          if (!hoverRef.current && !pendingHoverRef.current) return;
          const target = event.target instanceof Element ? event.target : null;
          if (target?.closest?.('[data-map-hover-kind]')) return;
          // Fallback for missed pointerout: when the pointer is over true empty space,
          // abandon a pending preview and let the active one leave. A clear already in
          // flight is left alone so moving across the canvas does not extend it.
          if (pendingHoverRef.current) {
            pendingHoverRef.current = null;
            window.clearTimeout(hoverTimerRef.current);
            hoverTimerRef.current = 0;
          }
          if (hoverRef.current && hoverClearTimerRef.current === 0) {
            scheduleHoverClear(hoverRef.current, { x: event.clientX, y: event.clientY });
          }
        },
        pointerLeave() {
          if (dragRef.current) return;
          const hadHover = hoverRef.current !== null;
          clearHoverTimers();
          if (!hadHover) return;
          hoverRef.current = null;
          refreshOverlay();
        },
        pointerDown(event) {
          if (event.button !== 0 || dragRef.current) return;
          const target = event.target instanceof Element ? event.target : null;
          if (!target) return;
          if (target.closest('button, a, input, textarea, select')) return;
          const head = target.closest('.dsh-pins-map-block-head');
          if (head) {
            startBlockDrag(event, head);
            return;
          }
          if (target.closest('.dsh-pins-map-block')) return;
          startPan(event);
        },
        click(event) {
          const target = event.target instanceof Element ? event.target : null;
          if (!target) return;
          const pinButton = target.closest('[data-map-pin-kind]');
          if (pinButton) {
            const focus = mapReadFocus(pinButton, 'pin');
            if (focus) togglePin(focus);
            return;
          }
          const host = blocksHostRef.current;
          if (!host || !host.contains(target)) return;
          const port = target.closest('.dsh-pins-map-port');
          if (port) {
            const blockEl = port.closest('[data-map-block]');
            const blockId = blockEl?.getAttribute('data-map-block') || '';
            const sourceFocus = mapReadFocus(port, 'hover');
            hoverRef.current = null;
            clearHoverTimers();
            if (sourceFocus) {
              pinnedRef.current = sourceFocus;
              setPinned(sourceFocus);
            }
            expandBlock(blockId);
            return;
          }
          const more = target.closest('.dsh-pins-map-load-more');
          if (more) {
            const blockId = more.getAttribute('data-map-more') || '';
            const sourceFocus = mapReadFocus(more, 'hover');
            hoverRef.current = null;
            clearHoverTimers();
            if (sourceFocus) {
              pinnedRef.current = sourceFocus;
              setPinned(sourceFocus);
            }
            loadMoreBlock(blockId);
            return;
          }
          const foldButton = target.closest('.dsh-pins-map-fold');
          if (foldButton) {
            toggleFoldForBlock(foldButton.closest('[data-map-block]'));
            return;
          }
          const head = target.closest('.dsh-pins-map-block-head');
          if (head) {
            if (suppressHeaderClickRef.current) {
              suppressHeaderClickRef.current = false;
              return;
            }
            toggleFoldForBlock(head.closest('[data-map-block]'));
            return;
          }
          const conv = target.closest('.dsh-pins-map-conv-card');
          if (conv) {
            const convId = conv.getAttribute('data-map-conv');
            if (convId) {
              clearHoverTimers();
              hoverRef.current = null;
              pinnedRef.current = null;
              setPinned(null);
              resetTagPaging();
              setFocus(convId);
            }
            return;
          }
          const pinCard = target.closest('.dsh-pins-map-pin-card');
          if (pinCard) {
            const pinId = pinCard.getAttribute('data-map-pin');
            const pin = pinId ? tagModel?.pinById.get(pinId) : null;
            if (pin) jumpToPassage(pin);
          }
        },
        keyDown(event) {
          if (event.key !== 'Enter' && event.key !== ' ') return;
          const target = event.target instanceof Element ? event.target : null;
          if (!target || target.closest('button')) return;
          const card = target.closest('.dsh-pins-map-conv-card, .dsh-pins-map-pin-card');
          if (card && card === target) {
            event.preventDefault();
            card.click();
          }
        },
        wheel(event) {
          event.preventDefault();
          if (dragRef.current) return;
          const body = bodyRef.current;
          if (!body) return;
          const rect = body.getBoundingClientRect();
          const sx = event.clientX - rect.left;
          const sy = event.clientY - rect.top;
          const current = viewRef.current;
          const factor = event.deltaY < 0 ? 1.1 : 0.9;
          const k = Math.min(2.4, Math.max(0.35, current.k * factor));
          const ratio = k / current.k;
          viewRef.current = {
            k,
            x: sx - (sx - current.x) * ratio,
            y: sy - (sy - current.y) * ratio,
          };
          applyView();
          hidePopover();
        },
        escape() {
          if (dragRef.current) {
            finishDragNow();
            return;
          }
          if (!pinnedRef.current && !hoverRef.current) return;
          clearHoverTimers();
          hoverRef.current = null;
          pinnedRef.current = null;
          setPinned(null);
          refreshOverlay();
        },
        refreshOverlay,
      };

      // Every React commit rebuilds the small DOM lookup maps and then lets the imperative
      // layer redraw. Hover does not get here: it only calls refreshOverlay.
      React.useLayoutEffect(() => {
        const host = blocksHostRef.current;
        const next = { blocks: new Map(), convCards: new Map(), pinCards: new Map(), colors: new Map() };
        if (host) {
          for (const element of host.querySelectorAll('[data-map-block]')) {
            const id = element.getAttribute('data-map-block');
            next.blocks.set(id, element);
            next.colors.set(id, element.getAttribute('data-map-color') || '');
          }
          for (const element of host.querySelectorAll('[data-map-conv]')) {
            next.convCards.set(element.getAttribute('data-map-conv'), element);
          }
          for (const element of host.querySelectorAll('[data-map-pin]')) {
            const pinId = element.getAttribute('data-map-pin');
            const tag = element.getAttribute('data-map-tag');
            let inner = next.pinCards.get(pinId);
            if (!inner) {
              inner = new Map();
              next.pinCards.set(pinId, inner);
            }
            inner.set(tag, element);
          }
        }
        domRef.current = next;
        if (!dragRef.current) {
          settleOffsetsAfterLayout();
          applyOffsets();
        }
        if (pinnedRef.current && !focusExists(pinnedRef.current)) {
          pinnedRef.current = null;
          setPinned(null);
        }
        if (hoverRef.current && !focusExists(hoverRef.current)) {
          hoverRef.current = null;
          pendingHoverRef.current = null;
        }
        refreshOverlay();
      });

      React.useLayoutEffect(() => {
        if (size.width <= 0 || size.height <= 0) return;
        if (fittedForRef.current === layerKey) return;
        const host = blocksHostRef.current;
        if (!host || !host.querySelector('[data-map-block]')) return;
        fittedForRef.current = layerKey;
        fitView();
      }, [layerKey, size.width, size.height, projectModel, tagModel]);

      React.useEffect(() => {
        const body = bodyRef.current;
        if (!body) return undefined;
        const measure = () => setSize({ width: body.clientWidth, height: body.clientHeight });
        measure();
        const observer = typeof ResizeObserver === 'function' ? new ResizeObserver(measure) : null;
        observer?.observe(body);
        return () => observer?.disconnect();
      }, []);

      React.useEffect(() => {
        const body = bodyRef.current;
        if (!body) return undefined;
        const pointerOver = (event) => apiRef.current?.pointerOver(event);
        const pointerOut = (event) => apiRef.current?.pointerOut(event);
        const pointerMove = (event) => apiRef.current?.pointerMove(event);
        const pointerLeave = () => apiRef.current?.pointerLeave();
        const pointerDown = (event) => apiRef.current?.pointerDown(event);
        const click = (event) => apiRef.current?.click(event);
        const keyDown = (event) => apiRef.current?.keyDown(event);
        const wheel = (event) => apiRef.current?.wheel(event);
        const onKey = (event) => {
          if (event.key !== 'Escape') return;
          const target = event.target;
          if (target instanceof Element && target.closest('input, textarea, [contenteditable="true"]')) return;
          apiRef.current?.escape();
        };
        body.addEventListener('pointerover', pointerOver);
        body.addEventListener('pointerout', pointerOut);
        body.addEventListener('pointermove', pointerMove);
        body.addEventListener('pointerleave', pointerLeave);
        body.addEventListener('pointerdown', pointerDown);
        body.addEventListener('click', click);
        body.addEventListener('keydown', keyDown);
        body.addEventListener('wheel', wheel, { passive: false });
        window.addEventListener('keydown', onKey);
        return () => {
          body.removeEventListener('pointerover', pointerOver);
          body.removeEventListener('pointerout', pointerOut);
          body.removeEventListener('pointermove', pointerMove);
          body.removeEventListener('pointerleave', pointerLeave);
          body.removeEventListener('pointerdown', pointerDown);
          body.removeEventListener('click', click);
          body.removeEventListener('keydown', keyDown);
          body.removeEventListener('wheel', wheel);
          window.removeEventListener('keydown', onKey);
          gestureCleanupRef.current?.();
          gestureCleanupRef.current = null;
          const state = dragRef.current;
          if (state?.frame) window.cancelAnimationFrame(state.frame);
          dragRef.current = null;
          window.clearTimeout(hoverTimerRef.current);
          window.clearTimeout(hoverClearTimerRef.current);
        };
      }, []);

      React.useEffect(() => {
        if (pendingChatTarget === '' || pendingChatTarget !== String(sessionId ?? '')) return;
        pendingChatTarget = '';
        try {
          openView?.('chat', '');
        } catch (error) {
          console.warn('[dsh-pins] 切换视图失败', error);
        }
      }, [sessionId, openView]);

      const empty = layerBlocks.length === 0;
      const lineLabels = { off: '关', block: '块间', all: '全部' };
      const lineTitles = {
        off: '默认关：只在悬停 / 钉住时显示关系线',
        block: '常显块与块之间的聚合关系：项目间总结 / 标签间共享片段',
        all: '常显所有可见的个体关系：对话间总结 / 同一片段副本',
      };
      const head = h(
        'div',
        { className: 'dsh-pins-map-head' },
        focus === null
          ? [
              h('b', { key: 'title' }, '片段地图'),
              h('span', { key: 'count', title: '连接按对话对计数；同一对对话之间可能有多条总结，权重在悬停线与块头徽标里' }, `${projectModel.blocks.length} 个项目 · ${projectModel.graph.nodes.length} 个对话 · ${projectModel.graph.edges.length} 条连接`),
              projectModel.graph.oversized > 0
                ? h(
                    'span',
                    { key: 'oversized', className: 'dsh-pins-map-badge', title: '覆盖对话太多的总结不画边，避免盖住别的关系' },
                    `另有 ${projectModel.graph.oversized} 条多对话总结`,
                  )
                : null,
            ]
          : [
              h(
                'button',
                {
                  key: 'back',
                  type: 'button',
                  className: 'dsh-pins-map-tool',
                  onClick: () => {
                    clearHoverTimers();
                    hoverRef.current = null;
                    pinnedRef.current = null;
                    setPinned(null);
                    resetTagPaging();
                    setFocus(null);
                  },
                },
                '← 全部对话',
              ),
              h('b', { key: 'title' }, focusTitle),
              h('span', { key: 'count' }, `${layerBlocks.length} 个标签块 · ${focusPins.length} 条片段`),
              h(
                'button',
                { key: 'open', type: 'button', className: 'dsh-pins-map-tool', onClick: () => openConversation(focus) },
                '打开对话 →',
              ),
            ],
        pinned
          ? h('span', { key: 'pinned', className: 'dsh-pins-map-badge dsh-pins-map-pinned', title: '按 Esc 或点空白处解除钉住' }, '已钉住 · Esc 解除')
          : null,
        h('span', { key: 'spacer', className: 'dsh-pins-map-spacer' }),
        h(
          'div',
          { key: 'line', className: 'dsh-pins-map-seg', role: 'group', 'aria-label': '关系线显示' },
          h('span', { className: 'dsh-pins-map-seg-label' }, '关系线'),
          ['off', 'block', 'all'].map((option) =>
            h(
              'button',
              {
                key: option,
                type: 'button',
                className: 'dsh-pins-map-seg-btn',
                'data-on': lineMode === option ? '' : undefined,
                title: lineTitles[option],
                onClick: () => setLineMode(option),
              },
              lineLabels[option],
            ),
          ),
        ),
        h(
          'button',
          {
            key: 'arrange',
            type: 'button',
            className: 'dsh-pins-map-tool',
            title: '清空块拖动偏移，回到默认排布',
            onClick: () => {
              finishDragNow();
              offsetsRef.current.clear();
              applyOffsets();
              refreshOverlay();
            },
          },
          '整理',
        ),
        h('button', { key: 'fit', type: 'button', className: 'dsh-pins-map-tool', onClick: fitView }, '适应窗口'),
        h(
          'button',
          {
            key: 'reset',
            type: 'button',
            className: 'dsh-pins-map-tool',
            title: '回到 1:1（保留块偏移）',
            onClick: () => {
              finishDragNow();
              viewRef.current = { k: 1, x: 0, y: 0 };
              applyView();
              hidePopover();
            },
          },
          '重置',
        ),
      );

      return h(
        'div',
        { className: 'dsh-pins-map' },
        head,
        h(
          'div',
          { ref: bodyRef, className: 'dsh-pins-map-body' },
          empty
            ? h(
                'div',
                { className: 'dsh-pins-map-empty' },
                focus === null
                  ? [
                      h('b', { key: 'b' }, '还没有可以连起来的片段'),
                      h('p', { key: 'p' }, '在对话里固定几段文字后，这里会按项目把对话排成块。'),
                    ]
                  : [
                      h('b', { key: 'b' }, '这个对话现在没有固定片段'),
                      h('p', { key: 'p' }, '回到全部对话，或者先在对话里固定几段。'),
                    ],
              )
            : h(
                'div',
                { ref: worldRef, className: 'dsh-pins-map-world' },
                h('svg', { ref: edgeRef, className: 'dsh-pins-map-edges', 'aria-hidden': 'true' }),
                h(
                  'div',
                  { ref: blocksHostRef, className: 'dsh-pins-map-blocks' },
                  h(
                    'div',
                    { className: 'dsh-pins-map-block-grid' },
                    focus === null
                      ? projectModel.blocks.map((block) => renderProjectBlock(block))
                      : layerBlocks.map((block) => renderTagBlock(block)),
                  ),
                ),
              ),
          h('div', { ref: popRef, className: 'dsh-pins-map-pop' }),
          pending
            ? h(
                'div',
                { className: 'dsh-pins-map-wait', role: 'status' },
                h('b', null, '正在切到对话并定位…'),
                h('span', null, '历史消息需要一点时间加载'),
              )
            : null,
          empty
            ? null
            : h(
                'div',
                { className: 'dsh-pins-map-hint' },
                '悬停看关联 · 点 ↔ / 同源徽标钉住 · Esc / 空白解除（无钉住时返回） · 拖块头 · 空白平移 · 滚轮缩放',
              ),
        ),
      );
    }

    /**
     * The edit face of one saved summary: title plus the raw Markdown body. The body is not
     * rendered while typing; "预览修改后内容" renders a snapshot of the current draft instead.
     */
    function SummaryEditor({ id }) {
      const [title, setTitle] = React.useState(() => summaryStore.get(id)?.title ?? '');
      const [body, setBody] = React.useState(() => summaryStore.get(id)?.body ?? '');
      const [preview, setPreview] = React.useState(null);
      const cancel = () => openSummaryModal({ kind: 'view', id });
      const save = () => {
        const cleanBody = body.trim();
        if (cleanBody === '') {
          announce('正文不能为空', 'error');
          return;
        }
        const cleanTitle = cleanSummaryTitle(title) || suggestSummaryTitle(cleanBody);
        const saved = summaryStore.update(id, { title: cleanTitle, body: cleanBody });
        if (!saved) {
          announce('保存失败：存储写不进去', 'error');
          return;
        }
        announce('已保存修改', 'info');
        openSummaryModal({ kind: 'view', id });
      };
      const previewTitle = preview ? cleanSummaryTitle(preview.title) || suggestSummaryTitle(preview.body) : '';
      const previewBody = preview ? preview.body.trim() : '';

      return h(
        'div',
        {
          className: 'summary-backdrop',
          onMouseDown: (event) => {
            if (event.target === event.currentTarget) cancel();
          },
        },
        h(
          'div',
          { className: 'summary-modal is-edit', role: 'dialog', 'aria-modal': 'true', 'aria-label': '编辑总结' },
          h(
            'div',
            { className: 'summary-head' },
            h('b', { className: 'summary-title' }, '编辑总结'),
            h('button', { type: 'button', className: 'mini', onClick: closeSummaryModal, title: '关闭（Esc）' }, '✕'),
          ),
          h('div', { className: 'summary-sub' }, '正文是 Markdown 原文，编辑时不渲染；需要时点「预览修改后内容」。'),
          h('input', {
            className: 'summary-title-input',
            value: title,
            placeholder: '标题（留空则取正文第一行）',
            'aria-label': '总结标题',
            autoFocus: true,
            maxLength: MAX_SUMMARY_TITLE,
            onChange: (event) => {
              setTitle(event.target.value);
              setPreview(null);
            },
          }),
          h('textarea', {
            className: 'summary-paste',
            value: body,
            placeholder: '总结正文（Markdown 原文）',
            'aria-label': '总结正文（Markdown 原文）',
            maxLength: MAX_SUMMARY_BODY,
            onChange: (event) => {
              setBody(event.target.value);
              setPreview(null);
            },
          }),
          preview
            ? h(
                'div',
                { className: 'summary-edit-preview' },
                h('div', { className: 'summary-sub' }, '预览'),
                h('b', { className: 'summary-title' }, previewTitle || '未命名总结'),
                previewBody === ''
                  ? h('div', { className: 'summary-sub' }, '正文为空，保存前请填写。')
                  : h('div', { className: 'summary-body md-body' }, renderMarkdown(previewBody)),
              )
            : null,
          h(
            'div',
            { className: 'summary-edit-actions' },
            h(
              'button',
              {
                type: 'button',
                className: 'mini',
                onClick: () => {
                  if (preview) setPreview(null);
                  else setPreview({ title, body });
                },
              },
              preview ? '隐藏预览' : '预览修改后内容',
            ),
            h('span', { className: 'summary-edit-spacer' }),
            h('button', { type: 'button', className: 'mini', onClick: cancel }, '取消'),
            h('button', { type: 'button', className: 'mini primary', onClick: save }, '保存修改'),
          ),
        ),
      );
    }

    /** The overlay modal: one saved summary, or a prompt waiting for a pasted answer. */
    function SummaryModal() {
      const [current, setCurrent] = React.useState(() => summaryUiState.current);
      const [text, setText] = React.useState('');
      const [title, setTitle] = React.useState('');
      const [tab, setTab] = React.useState('body');
      // The sources panel has its own height: on the graph tab there is no body to push it
      // open, and a max-height let it collapse to one line. Dragging the bar adjusts it.
      const [sourcesHeight, setSourcesHeight] = React.useState(180);
      const resizeRef = React.useRef(null);
      const [confirmRegen, setConfirmRegen] = React.useState(null);
      const [, setTaskTick] = React.useState(0);
      React.useEffect(() => subscribeSummaryTasks(() => setTaskTick((value) => value + 1)), []);
      React.useEffect(() => {
        const off = subscribeSummaryUi(() => {
          setCurrent(summaryUiState.current);
          setText('');
          setTitle('');
          setTab('body');
        });
        return off;
      }, []);
      React.useEffect(() => {
        const onKey = (event) => {
          if (event.key === 'Escape') {
            event.stopPropagation();
            closeSummaryModal();
          }
        };
        if (current) {
          window.addEventListener('keydown', onKey, true);
          return () => window.removeEventListener('keydown', onKey, true);
        }
        return undefined;
      }, [current]);
      if (!current) return null;

      const close = () => closeSummaryModal();
      const backdrop = (event) => {
        if (event.target === event.currentTarget) close();
      };

      if (current.kind === 'view') {
        const item = summaryStore.get(current.id);
        if (!item) {
          close();
          return null;
        }
        return h(
          'div',
          { className: 'summary-backdrop', onMouseDown: backdrop },
          h(
            'div',
            { className: 'summary-modal', role: 'dialog', 'aria-modal': 'true', 'aria-label': item.title },
            h(
              'div',
              { className: 'summary-head' },
              h('b', { className: 'summary-title' }, item.title),
              h('button', { type: 'button', className: 'mini', onClick: close, title: '关闭（Esc）' }, '✕'),
            ),
            h('div', { className: 'summary-sub' }, summaryMetaLine(item)),
            item.sources.length > 0
              ? h(
                  'div',
                  { className: 'summary-tabs' },
                  h('button', { type: 'button', className: 'mini', 'data-on': tab === 'body' ? '' : undefined, onClick: () => setTab('body') }, '正文'),
                  h('button', { type: 'button', className: 'mini', 'data-on': tab === 'graph' ? '' : undefined, onClick: () => setTab('graph') }, '关系图'),
                )
              : null,
            tab === 'graph' && item.sources.length > 0
              ? h(SummaryGraph, { item })
              : h('div', { className: 'summary-body md-body' }, renderMarkdown(item.body)),
            item.sources.length > 0
              ? h(
                  'div',
                  { className: 'summary-sources', style: { height: `${Math.round(sourcesHeight)}px` } },
                  h('div', {
                    className: 'summary-resizer',
                    title: '拖动调整来源区高度',
                    onPointerDown: (event) => {
                      event.currentTarget.setPointerCapture?.(event.pointerId);
                      resizeRef.current = { pointerId: event.pointerId, y: event.clientY, height: sourcesHeight };
                    },
                    onPointerMove: (event) => {
                      const drag = resizeRef.current;
                      if (!drag || drag.pointerId !== event.pointerId) return;
                      const next = drag.height + (drag.y - event.clientY);
                      setSourcesHeight(Math.max(72, Math.min(window.innerHeight * 0.6, next)));
                    },
                    onPointerUp: () => {
                      resizeRef.current = null;
                    },
                    onPointerCancel: () => {
                      resizeRef.current = null;
                    },
                  }),
                  h('div', { className: 'summary-sub' }, '来源'),
                  item.sources.map((source, index) =>
                    h(
                      'div',
                      { key: `${source.sessionId}:${source.pinId}`, className: 'summary-source' },
                      h('span', { className: 'summary-source-where' }, `[${index + 1}] ${source.sessionTitle || '未命名'}${source.turn ? ` · 第 ${source.turn} 轮` : ''}`),
                      h('span', { className: 'summary-source-excerpt' }, source.excerpt || '（片段已被删除）'),
                    ),
                  ),
                )
              : null,
            confirmRegen
              ? h(
                  'div',
                  { className: 'summary-confirm', role: 'alertdialog' },
                  h('p', null, `将使用「${readModelsState().items.find((model) => model.id === confirmRegen.modelId)?.name ?? '模型'}」再次调用 API 生成总结，会消耗 token。`),
                  confirmRegen.note ? h('p', { className: 'hint' }, confirmRegen.note) : null,
                  h(
                    'div',
                    { className: 'summary-actions' },
                    h('button', { type: 'button', className: 'mini', onClick: () => setConfirmRegen(null) }, '取消'),
                    h(
                      'button',
                      {
                        type: 'button',
                        className: 'mini primary',
                        onClick: () => {
                          const payload = confirmRegen;
                          setConfirmRegen(null);
                          closeSummaryModal();
                          const task = startSummaryTask(payload.sources, payload.prompt, payload.modelId, payload.itemId);
                          if (task) openSummaryModal({ kind: 'stream', taskId: task.id });
                        },
                      },
                      '确定',
                    ),
                  ),
                )
              : null,
            h(
              'div',
              { className: 'summary-actions' },
              item.draft
                ? h('button', {
                    type: 'button',
                    className: 'mini primary',
                    onClick: () => {
                      summaryStore.update(item.id, { draft: false });
                      announce('已保存这条总结', 'info');
                      close();
                    },
                  }, '保存')
                : null,
              h(
                'button',
                {
                  type: 'button',
                  className: 'mini',
                  onClick: () => {
                    const quote = buildSummaryQuote(item);
                    void requestQuote({}, quote.text, quote.origin, false).then((outcome) => {
                      if (outcome.viaClipboard) announce('没有可用的输入框，已把总结引用复制到剪贴板');
                      else if (outcome.ok) announce(quote.truncated ? `已把总结引用放进输入框（前 ${readSummaryQuoteLimit()} 字）` : '已把总结引用放进输入框');
                      else announce(`引用失败：${outcome.message ?? outcome.reason ?? '未知原因'}`, 'error');
                    });
                  },
                },
                '引用到输入框',
              ),
              h('button', { type: 'button', className: 'mini', onClick: () => copyText(item.body, '已复制总结正文') }, '复制正文'),
              h('button', {
                type: 'button',
                className: 'mini',
                onClick: () => openSummaryModal({ kind: 'edit', id: item.id }),
              }, '编辑'),
              h('button', {
                type: 'button',
                className: 'mini',
                onClick: () => {
                  // Prompt sources carry text only; the record keeps the original sources
                  // (with sessionId/pinId), or the saved summary would lose its whole graph.
                  // Prefer the passage as it is stored now: `excerpt` is a 200-char snapshot taken
                  // when the summary was made, so regenerating from it would quietly summarize a
                  // prefix of the passage instead of the passage.
                  let excerptOnly = 0;
                  const promptSources = item.sources.map((source) => {
                    const stored = store.get(source.sessionId, source.pinId);
                    const text = typeof stored?.text === 'string' && stored.text !== '' ? stored.text : '';
                    if (text === '') excerptOnly += 1;
                    return { sessionTitle: source.sessionTitle, turn: source.turn, text: text !== '' ? text : source.excerpt };
                  });
                  const prompt = buildSummaryPrompt(readPromptTemplate(), promptSources);
                  // With a model configured this is a real API call, so ask first — it costs
                  // tokens. Without one it falls back to the copy-paste flow.
                  const resolved = resolveRegenerateModel(item);
                  const note = [
                    resolved.reason,
                    excerptOnly > 0 ? `有 ${excerptOnly} 条来源已删除，只能用摘录` : '',
                  ].filter(Boolean).join('；');
                  if (resolved.modelId !== '') {
                    setConfirmRegen({
                      sources: item.sources,
                      prompt,
                      itemId: item.id,
                      modelId: resolved.modelId,
                      note,
                    });
                    return;
                  }
                  if (anyModelConfigured()) {
                    announce(note, 'error');
                    return;
                  }
                  openSummaryModal({ kind: 'paste', prompt, sources: item.sources, editing: item });
                  if (excerptOnly > 0) announce(`有 ${excerptOnly} 条来源已删除，只能用摘录`);
                },
              }, '重新生成'),
              h('button', {
                type: 'button',
                className: 'mini danger',
                onClick: () => {
                  const removed = summaryStore.remove(item.id);
                  announce(removed ? '已删除这条总结' : '删除失败：存储写不进去', removed ? 'info' : 'error');
                  if (removed) close();
                },
              }, '删除'),
            ),
          ),
        );
      }

      if (current.kind === 'stream') {
        const task = summaryTaskState.items.find((item) => item.id === current.taskId);
        // A failed task stays in the list (status 'error') so its reason and a retry stay
        // reachable; only a collected one disappears. "生成中…" must not outlive the request,
        // or the user waits for a reply that already failed and will never arrive.
        const running = task?.status === 'running';
        return h(
          'div',
          { className: 'summary-backdrop', onMouseDown: backdrop },
          h(
            'div',
            { className: 'summary-modal', role: 'dialog', 'aria-modal': 'true', 'aria-label': running ? '生成中' : '生成总结' },
            h(
              'div',
              { className: 'summary-head' },
              h('b', { className: 'summary-title' }, running ? '生成中…' : task ? '生成失败' : '生成已结束'),
              h('button', { type: 'button', className: 'mini', onClick: close, title: running ? '关闭（任务继续在前台列表里）' : '关闭（Esc）' }, '✕'),
            ),
            h(
              'div',
              { className: 'summary-sub' },
              running ? '模型正在返回内容，可以随时取消' : task ? String(task.error || '未知错误') : '结果已保存为草稿',
            ),
            h('div', { className: 'summary-body md-body' }, task?.text ? task.text : running ? '正在等待模型返回…' : ''),
            h(
              'div',
              { className: 'summary-actions' },
              running
                ? h('button', { type: 'button', className: 'mini danger', onClick: () => { cancelSummaryTask(current.taskId); close(); } }, '取消生成')
                : task
                  ? h(
                      React.Fragment,
                      null,
                      h('button', { type: 'button', className: 'mini', onClick: () => { retrySummaryTask(current.taskId); close(); } }, '重试'),
                      h('button', { type: 'button', className: 'mini', onClick: close }, '关闭'),
                    )
                  : h('button', { type: 'button', className: 'mini', onClick: close }, '关闭'),
            ),
          ),
        );
      }

      if (current.kind === 'edit') {
        const item = summaryStore.get(current.id);
        if (!item) {
          close();
          return null;
        }
        return h(SummaryEditor, { key: item.id, id: item.id });
      }

      // Paste mode: the prompt is built and copied; the answer comes back from wherever the
      // user sent it. This is the zero-configuration path — no endpoint, no key, no CORS.
      const editing = current.editing ?? null;
      const save = () => {
        const reply = text.trim();
        if (reply === '') {
          announce('先把 AI 的回复粘贴进来', 'error');
          return;
        }
        const typedTitle = cleanSummaryTitle(title);
        const parsed = typedTitle === '' ? splitSummaryReply(reply) : { title: typedTitle, body: reply };
        const body = parsed.body.trim();
        if (body === '') {
          announce('正文不能为空', 'error');
          return;
        }
        const record = {
          id: editing?.id ?? newId(),
          title: parsed.title || suggestSummaryTitle(body),
          body,
          createdAt: editing?.createdAt ?? Date.now(),
          model: '',
          sources: current.sources ?? [],
        };
        const saved = editing ? summaryStore.update(editing.id, record) : summaryStore.add(record);
        if (!saved) {
          announce('保存失败：存储写不进去', 'error');
          return;
        }
        closeSummaryModal();
        announce(editing ? '已更新这条总结' : '已保存为新总结', 'info');
        PINS_EVENTS.dispatchEvent(new CustomEvent('summary-created', { detail: { view: 'summaries' } }));
      };

      return h(
        'div',
        { className: 'summary-backdrop', onMouseDown: backdrop },
        h(
          'div',
          { className: 'summary-modal is-paste', role: 'dialog', 'aria-modal': 'true', 'aria-label': editing ? '重新生成' : '生成总结' },
          h(
            'div',
            { className: 'summary-head' },
            h('b', { className: 'summary-title' }, editing ? '重新生成：粘贴新的回复' : '粘贴 AI 的回复'),
            h('button', { type: 'button', className: 'mini', onClick: close, title: '关闭（Esc）' }, '✕'),
          ),
          h('div', { className: 'summary-sub' }, `提示词已复制（${(current.sources ?? []).length} 条片段）。把它粘到你常用的 AI 里，再把 AI 给出的总结粘到下面，点保存即可。`),
          h('details', { className: 'summary-prompt' }, h('summary', null, '查看提示词'), h('pre', null, current.prompt)),
          h('div', { className: 'summary-actions' }, h('button', { type: 'button', className: 'mini', onClick: () => copyText(current.prompt, '已复制提示词') }, '重新复制提示词')),
          h('input', { className: 'summary-title-input', value: title, placeholder: '标题（留空则取回复第一行，并从正文中移除）', onChange: (event) => setTitle(event.target.value) }),
          h('textarea', { className: 'summary-paste', value: text, placeholder: '把 AI 的回复粘贴到这里', onChange: (event) => setText(event.target.value) }),
          h(
            'div',
            { className: 'summary-actions' },
            h('button', { type: 'button', className: 'mini', onClick: copyText.bind(null, current.prompt, '已复制提示词') }, '复制提示词'),
            h('button', { type: 'button', className: 'mini primary', onClick: save }, editing ? '保存修改' : '保存为总结'),
          ),
        ),
      );
    }

    //#endregion

    /**
     * The batch action dialog: add one tag, quote into the composer, or unpin — each over
     * the frozen list of selected pins, and each confirmed before it writes anything.
     *
     * It lives in `shell.overlay` with the summary modal, not inside the panel: the panel
     * is clipped to the sidebar and scrolls, and a destructive confirmation must not be
     * something a scroll can hide half of. The dialog never reads the selection again:
     * it executes the snapshot it was opened with, so the list the user confirms is the
     * list that is acted on.
     */
    function BatchDialog() {
      const [current, setCurrent] = React.useState(() => batchDialogState.current);
      const [draft, setDraft] = React.useState('');
      const [busy, setBusy] = React.useState(false);
      const [error, setError] = React.useState('');
      const inputRef = React.useRef(null);
      const dialogRef = React.useRef(null);
      const runningRef = React.useRef(false);

      React.useEffect(
        () =>
          subscribeBatchDialog(() => {
            setCurrent(batchDialogState.current);
            setDraft('');
            setBusy(false);
            setError('');
            runningRef.current = false;
          }),
        [],
      );

      React.useEffect(() => {
        if (!current) return undefined;
        const onKey = (event) => {
          if (event.key !== 'Escape') return;
          // Esc while an IME is composing cancels the composition, not the dialog.
          if (event.isComposing === true) return;
          event.stopPropagation();
          if (!runningRef.current) closeBatchDialog();
        };
        window.addEventListener('keydown', onKey, true);
        return () => window.removeEventListener('keydown', onKey, true);
      }, [current]);

      React.useEffect(() => {
        if (!current) return undefined;
        const previous = document.activeElement;
        // The tag dialog starts in its input; the other two start on the dialog itself so
        // keyboard focus is inside the modal and Tab walks its own buttons only.
        if (current.kind === 'tag') inputRef.current?.focus();
        else dialogRef.current?.focus();
        // Closing hands focus back to whatever opened the dialog (the "加标签" button, …).
        return () => {
          if (previous && typeof previous.focus === 'function' && previous.isConnected !== false) previous.focus();
        };
      }, [current]);

      if (!current) return null;

      const { kind, entries = [], sessionId, wake } = current;
      const total = entries.length;
      const tag = normalizeTag(draft);
      const already = tag === '' ? 0 : entries.filter((row) => (row.tags ?? []).includes(tag)).length;
      const adding = total - already;
      const chars = entries.reduce((sum, row) => sum + String(row.text ?? '').length, 0);
      const meta = {
        tag: {
          glyph: '#',
          title: `给 ${total} 条片段加标签`,
          hint: '同一个标签会加到每一条选中的片段上。',
          confirm: '确认添加',
        },
        quote: {
          glyph: '❞',
          title: `把 ${total} 条片段引用到输入框`,
          hint: '按勾选顺序插入当前输入框，每段都带自己的来源行。',
          confirm: '确认引用',
        },
        unpin: {
          glyph: '✕',
          title: `取消固定 ${total} 条片段`,
          hint: '只从固定列表里移除这些片段，原对话内容不受影响。',
          confirm: '确认取消固定',
        },
      }[kind];
      if (!meta) return null;

      const close = () => {
        if (runningRef.current) return;
        closeBatchDialog();
      };

      /** Keep Tab inside the modal: a confirmation must not let focus wander behind it. */
      const keepFocusInside = (event) => {
        if (event.key !== 'Tab') return;
        const root = dialogRef.current;
        if (!root) return;
        const focusable = [...root.querySelectorAll('button:not(:disabled), input:not(:disabled), [tabindex]:not([tabindex="-1"])')];
        if (focusable.length === 0) {
          event.preventDefault();
          return;
        }
        const first = focusable[0];
        const last = focusable[focusable.length - 1];
        const active = document.activeElement;
        if (active === root) {
          event.preventDefault();
          (event.shiftKey ? last : first).focus();
          return;
        }
        if (event.shiftKey && active === first) {
          event.preventDefault();
          last.focus();
        } else if (!event.shiftKey && active === last) {
          event.preventDefault();
          first.focus();
        }
      };

      const applyTag = () => {
        if (runningRef.current || tag === '' || adding === 0) return;
        runningRef.current = true;
        const result = store.addTagMany(
          entries.map((row) => ({ sessionId: row.sessionId, pinId: row.pinId })),
          tag,
        );
        runningRef.current = false;
        closeBatchDialog();
        const bits = [];
        if (result.added > 0) bits.push(`已给 ${result.added} 条片段加上 #${tag}`);
        if (result.skipped > 0) bits.push(`${result.skipped} 条原本已有`);
        if (result.missing > 0) bits.push(`${result.missing} 条已经不在了`);
        announce(bits.join('，') || `没有片段加上 #${tag}`);
      };

      const applyQuote = () => {
        if (runningRef.current) return;
        const markdown = buildQuoteBundle(entries.map((row) => ({ text: row.text, origin: row.origin })));
        if (markdown.trim() === '') {
          setError('选中的片段没有可引用的文字');
          return;
        }
        runningRef.current = true;
        setBusy(true);
        setError('');
        void requestQuoteMarkdown(markdown, sessionId, wake).then((outcome) => {
          if (outcome?.ok) {
            runningRef.current = false;
            setBusy(false);
            closeBatchDialog();
            if (outcome.viaClipboard) announce(`没有可用的输入框，已把 ${total} 条引用复制到剪贴板`);
            else announce(`已把 ${total} 条引用放进输入框`);
            return;
          }
          runningRef.current = false;
          setBusy(false);
          setError(`引用失败：${outcome?.message ?? outcome?.reason ?? '未知原因'}`);
        });
      };

      const applyUnpin = () => {
        if (runningRef.current) return;
        runningRef.current = true;
        const removed = store.removeMany(
          entries.map((row) => ({ sessionId: row.sessionId, pinId: row.pinId })),
        );
        forgetSelectedIds(entries.map((row) => row.pinId));
        runningRef.current = false;
        closeBatchDialog();
        announce(removed > 0 ? `已取消固定 ${removed} 条片段` : '这些片段已经不在固定列表里了');
      };

      const confirm = kind === 'tag' ? applyTag : kind === 'quote' ? applyQuote : applyUnpin;

      // Tags that every selected pin already carries cannot do anything, so they are not
      // offered; anything else in the vocabulary can be picked with one click instead of
      // retyped. New names are still typed in the input above.
      const suggestions =
        kind === 'tag'
          ? tagVocabulary()
              .filter((row) => !entries.every((entry) => (entry.tags ?? []).includes(row.tag)))
              .sort((left, right) => right.count - left.count || left.tag.localeCompare(right.tag, 'zh-Hans-CN'))
              .slice(0, 12)
          : [];

      return h(
        'div',
        {
          className: 'batch-backdrop',
          onMouseDown: (event) => {
            if (event.target === event.currentTarget) close();
          },
        },
        h(
          'div',
          {
            ref: dialogRef,
            className: 'batch-dialog',
            'data-kind': kind,
            role: 'dialog',
            'aria-modal': 'true',
            'aria-label': meta.title,
            tabIndex: -1,
            onKeyDown: keepFocusInside,
          },
          h(
            'div',
            { className: 'batch-head' },
            h('span', { className: 'batch-glyph', 'aria-hidden': 'true' }, meta.glyph),
            h('b', { className: 'batch-title' }, meta.title),
            h(
              'button',
              {
                type: 'button',
                className: 'batch-close',
                title: busy ? '正在处理，稍等' : '关闭（Esc）',
                'aria-label': '关闭',
                disabled: busy,
                onClick: close,
              },
              '✕',
            ),
          ),
          h('div', { className: 'batch-sub' }, meta.hint),
          h(
            'div',
            { className: 'batch-list', role: 'list' },
            entries.map((row) => {
              const has = kind === 'tag' && tag !== '' && (row.tags ?? []).includes(tag);
              return h(
                'div',
                { key: `${row.sessionId}:${row.pinId}`, className: 'batch-item', role: 'listitem' },
                h(
                  'div',
                  { className: 'batch-item-where' },
                  h('span', { className: 'batch-item-origin' }, row.origin || '片段'),
                  has ? h('span', { className: 'batch-item-flag' }, '已有') : null,
                ),
                h('div', { className: 'batch-item-text' }, row.excerpt || '（空）'),
              );
            }),
          ),
          kind === 'tag'
            ? h(
                'div',
                { className: 'batch-tagbox' },
                h('input', {
                  ref: inputRef,
                  value: draft,
                  maxLength: 24,
                  placeholder: '输入标签名，或从下面选一个已有标签',
                  'aria-label': '标签名',
                  disabled: busy,
                  onChange: (event) => setDraft(event.target.value),
                  onKeyDown: (event) => {
                    // An IME commit is Enter too; submitting there would cut the composition short.
                    if (event.nativeEvent?.isComposing === true) return;
                    if (event.key !== 'Enter') return;
                    event.preventDefault();
                    applyTag();
                  },
                }),
                suggestions.length > 0
                  ? h(
                      'div',
                      { className: 'batch-suggest', role: 'group', 'aria-label': '已有标签' },
                      suggestions.map((row) =>
                        h(
                          'button',
                          {
                            key: row.tag,
                            type: 'button',
                            className: 'batch-chip',
                            disabled: busy,
                            title: `${row.count} 条片段在用；点一下填进输入框`,
                            'data-on': tag === row.tag ? '' : undefined,
                            onClick: () => {
                              setDraft(row.tag);
                              inputRef.current?.focus();
                            },
                          },
                          `#${row.tag}`,
                        ),
                      ),
                    )
                  : null,
              )
            : null,
          kind === 'tag'
            ? h(
                'div',
                { className: tag !== '' && adding === 0 ? 'batch-hint is-warn' : 'batch-hint' },
                tag === ''
                  ? draft.trim() === ''
                    ? '输入一个标签名，或从上面选一个已有标签。'
                    : '标签名去掉 # 和首尾空白后不能为空。'
                  : already === total
                    ? `这 ${total} 条片段都已经有 #${tag} 了，不用再加。`
                    : already > 0
                      ? `${already} 条已有 #${tag}，会给另外 ${adding} 条加上。`
                      : `会给全部 ${total} 条片段加上 #${tag}。`,
              )
            : null,
          kind === 'quote'
            ? h('div', { className: 'batch-hint' }, `共 ${chars} 字。插入后仍可编辑；发送前不会离开输入框。`)
            : null,
          kind === 'unpin'
            ? h(
                'div',
                { className: 'batch-warn' },
                `取消固定后，这 ${total} 条片段及其标签会从固定列表里移除，无法撤销。原对话内容不受影响。`,
              )
            : null,
          error !== '' ? h('div', { className: 'batch-error', role: 'alert' }, error) : null,
          h(
            'div',
            { className: 'batch-actions' },
            h('button', { type: 'button', className: 'batch-btn', disabled: busy, onClick: close }, '取消'),
            h(
              'button',
              {
                type: 'button',
                className: kind === 'unpin' ? 'batch-btn is-danger' : 'batch-btn is-primary',
                disabled: busy || (kind === 'tag' && (tag === '' || adding === 0)),
                onClick: confirm,
              },
              busy ? '插入中…' : meta.confirm,
            ),
          ),
        ),
      );
    }

    //#endregion

    function PinCard({ sessionId, pin, current, taggable, onTagChange, onQuote, context, cardState, foreign, missingSession, selecting, selected, onToggleSelect }) {
      const [draft, setDraft] = React.useState('');
      const [active, setActive] = React.useState(-1);
      const [moved, setMoved] = React.useState(false);
      const [listClosed, setListClosed] = React.useState(false);
      const [composing, setComposing] = React.useState(false);
      const [frozenRows, setFrozenRows] = React.useState([]);
      const rootRef = React.useRef(null);
      const open = cardState?.isOpen?.(pin.id) === true;
      const managing = cardState?.isManaging?.(pin.id) === true;

      // Ranked per keystroke over the whole vocabulary. Only the card being edited
      // computes this, so the cost is one pass rather than one per card, and reading the
      // store fresh keeps the list right after a tag is added from anywhere else.
      const filteredRows =
        managing && taggable ? suggestTags(tagVocabulary(), draft, new Set(pin.tags ?? [])) : [];
      // Freezing is state, not a ref. An IME often fires the final input event — whose value
      // is already the committed text — *before* `compositionend`, so flipping a ref there
      // left the frozen rows on screen with no further render to clear them: the list only
      // refreshed after the next keystroke.
      const suggestRows = listClosed ? [] : composing ? frozenRows : filteredRows;

      React.useLayoutEffect(() => {
        // An expanded card near the bottom of the list would otherwise grow past the
        // viewport. Scrolling the list by exactly the overflow is instant on purpose:
        // a smooth scroll while the pointer rests on the card moves the card away from
        // the cursor and starts an open/close oscillation.
        if (!open) return;
        const root = rootRef.current;
        const scroller = root?.closest('.dsh-pins-root .scroll');
        if (!root || !scroller) return;
        const overflow = root.getBoundingClientRect().bottom - scroller.getBoundingClientRect().bottom;
        if (overflow > 0) scroller.scrollTop += overflow;
      }, [open]);

      const submit = () => {
        const tag = normalizeTag(draft);
        const typed = draft.trim() !== '';
        setDraft('');
        setActive(-1);
        setMoved(false);
        if (tag === '') {
          // Typing only `#` normalized to nothing; say so instead of clearing the box
          // and appearing to have accepted it. This happens in the panel, so the panel
          // is where it belongs.
          if (typed) announce('标签名不能只有 # 或空格', 'error');
          return;
        }
        const added = onTagChange('add', tag);
        // Adding never removes, so say why nothing happened instead of toggling.
        if (added === false) announce(`已经有 #${tag} 这个标签了`);
      };

      /**
       * Apply a tag picked from the list, or commit the typed text when none was picked.
       *
       * Picking keeps the editor open and clears the box, because adding two tags in a row
       * is the common case.
       */
      const applyTag = (picked) => {
        if (picked === undefined) {
          submit();
          return;
        }
        const tag = normalizeTag(picked);
        setDraft('');
        setActive(-1);
        setMoved(false);
        setListClosed(false);
        if (tag === '') return;
        const added = onTagChange('add', tag);
        if (added === false) announce(`已经有 #${tag} 这个标签了`);
      };

      const jump = () => {
        // A card in 「全部」 can belong to another conversation, whose rows are not in the
        // DOM at all. "Scroll up to load history" would be advice that cannot work there,
        // and switching the conversation is the one thing this panel promised not to do.
        if (foreign) {
          announce('这条固定片段属于另一个对话，在这里点它不会切换对话；想跳回原文请先切到那个对话。', 'error');
          return;
        }
        let verdict = 'missing';
        try {
          verdict = jumpToPin(pin, context);
        } catch (error) {
          console.error('[dsh-pins] 跳回原文失败', error);
        }
        if (verdict === 'missing') {
          // Through `announce`, not as a bare string in the event detail: the panel reads
          // `detail.text`, so the string form produced an **empty** notice — the click did
          // nothing and said nothing, which is the one outcome this path must not have.
          announce('这条消息还没加载进当前窗口：先向上滚动加载历史，再点一次。', 'error');
          return;
        }
        PINS_EVENTS.dispatchEvent(new Event('jump'));
      };

      /**
       * The card's click surface.
       *
       * Clicking the passage always jumps back to the source. Toggling the tag editor
       * on a click anywhere was wrong in practice: the card expands on hover, so a
       * click almost never lands in the collapsed state the old rule assumed, and the
       * primary action — go to the source — became unreachable. The editor now has its
       * own controls (the `#` button, and the card's chrome around the passage), and
       * the passage keeps the one meaning it has everywhere else.
       */
      const onCardClick = (event) => {
        if (event.target.closest?.('.tagrow, .tagmgr, .ops, .tagrow-chips')) return;
        if (event.target.closest?.('.txt')) {
          jump();
          return;
        }
        if (open || managing) cardState?.toggleManage?.(pin.id);
        else jump();
      };

      const onKeyDown = (event) => {
        if (event.key === 'Escape') {
          if (managing) {
            event.preventDefault();
            cardState?.toggleManage?.(pin.id);
          }
          return;
        }
        // Keys pressed on a control inside the card belong to that control: bubbling
        // them here made Enter on a button jump or toggle the card a second time.
        if (
          event.target !== event.currentTarget &&
          event.target?.closest?.('button, input, textarea, select, a, .tagrow, .tagmgr')
        ) {
          return;
        }
        if (event.key === 'Enter' || event.key === ' ') {
          event.preventDefault();
          if (selecting) {
            onToggleSelect?.(pin.id);
            return;
          }
          if (event.target?.closest?.('.txt') || !open) jump();
          else cardState?.toggleManage?.(pin.id);
        }
      };

      const ops = [
        taggable
          ? h(
              'button',
              {
                key: 'tag',
                type: 'button',
                title: managing ? '收起标签编辑' : '加标签 / 编辑标签',
                onClick: (event) => {
                  event.stopPropagation();
                  cardState?.toggleManage?.(pin.id);
                },
              },
              '#',
            )
          : null,
        typeof onQuote === 'function'
          ? h(
              'button',
              {
                key: 'quote',
                type: 'button',
                title: '把这段作为引用放进输入框',
                onClick: (event) => {
                  event.stopPropagation();
                  onQuote(pin);
                },
              },
              '❞',
            )
          : null,
        h(
          'button',
          {
            key: 'copy',
            type: 'button',
            title: '复制原文',
            onClick: (event) => {
              event.stopPropagation();
              // The raw form is what the user selected; the normalized anchor would paste a
              // code block as one line. Going through copyText reports whether it landed.
              const raw = pin.anchor?.rawQuote || pin.text || '';
              if (raw !== '') void copyText(raw, '已复制原文');
            },
          },
          '⧉',
        ),
        h(
          'button',
          {
            key: 'remove',
            type: 'button',
            title: '取消固定',
            onClick: (event) => {
              event.stopPropagation();
              store.remove(sessionId, pin.id);
            },
          },
          '✕',
        ),
      ].filter(Boolean);

      const bodyClass = pin.anchor?.block === 'code' ? 'txt txt-code' : 'txt';
      const fullText = pin.text ?? '';

      return h(
        'div',
        {
          ref: rootRef,
          'data-dsh-pins': '',
          className: 'dsh-pins-card',
          // How a chip in the composer finds this exact card again; the click-to-reveal
          // pulse is applied to this node rather than through render state.
          'data-pin-id': pin.id,
          'data-kind': pin.anchor?.kind ?? '',
          'data-block': pin.anchor?.block ?? 'prose',
          'data-lines': cardLines(fullText),
          'data-current': current ? '' : undefined,
          'data-picked': selecting && selected ? '' : undefined,
          'data-open': open ? '' : undefined,
          'data-managing': managing ? '' : undefined,
          role: 'button',
          tabIndex: 0,
          // No `title`: the native tooltip would pop over the expanded body and fight it.
          ...CARD_GUARD,
          onMouseEnter: () => cardState?.requestOpen?.(pin.id),
          onMouseLeave: () => cardState?.requestClose?.(pin.id),
          onClick: selecting
            ? (event) => {
                event.stopPropagation();
                onToggleSelect?.(pin.id);
              }
            : onCardClick,
          onKeyDown,
        },
        h(
          'div',
          { className: 'meta' },
          selecting
            ? h('span', { className: 'pick', title: selected ? '已选' : '未选', 'aria-hidden': 'true' }, selected ? '✓' : '')
            : null,
          h('span', { className: 'dot' }),
          h('span', null, sourceLabel(pin)),
          pin.anchor?.turn ? h('span', null, `第 ${pin.anchor.turn} 轮`) : null,
          pin.anchor?.block === 'code' ? h('span', null, `代码${pin.anchor.lang ? ` · ${pin.anchor.lang}` : ''}`) : null,
          truncatedMark(pin, fullText)
            ? h(
                'span',
                { className: 'warn', title: `这段文字超过单条上限，只保存了前 ${MAX_CHARS} 字` },
                '已截断',
              )
            : null,
          missingSession
            ? h(
                'span',
                { className: 'warn', title: '这条对话不在这台机器上：卡片仍可查看、复制、加标签，但跳不回原文' },
                '原会话不在本机',
              )
            : null,
          markerReport.get(pin.id) === 'folded'
            ? h(
                'span',
                { className: 'hint', title: '这段文字在折叠的推理 / 工具输出里：点卡片会展开它并高亮' },
                '该段被折叠',
              )
            : null,
          markerReport.get(pin.id) === 'miss'
            ? h('span', { className: 'warn', title: '这条消息在屏幕上，但没能定位到选中的那段文字：点卡片会跳到整条消息' }, '原文未找到')
            : null,
          h('span', { className: 'time' }, relTime(pin.pinnedAt)),
          // The actions live inside the meta row, and the row hides its own trailing text
          // while they show. They used to sit on the card instead, which left the time
          // visible *through* the gap between two buttons.
          h('div', { className: 'ops' }, ops),
        ),
        h('div', { className: `${bodyClass}${open ? ' is-open' : ''}` }, fullText),
        open && missingSession
          ? h(
              'div',
              { className: 'note' },
              '这条固定片段来自另一台机器或已删除的对话：内容都在，但原文不在这台机器上，点卡片不会跳转。把对应的 .dsh/sessions 拷回来就会恢复可跳转。',
            )
          : null,
        Array.isArray(pin.tags) && pin.tags.length > 0
          ? h(
              'div',
              { className: 'tags' },
              pin.tags.map((tag) =>
                h(
                  'span',
                  {
                    key: tag,
                    className: 'tag',
                    onClick: (event) => {
                      event.stopPropagation();
                      PINS_EVENTS.dispatchEvent(new CustomEvent('filter', { detail: tag }));
                    },
                  },
                  `#${tag}`,
                ),
              ),
            )
          : null,
        managing
          ? h(
              'div',
              {
                className: 'tagrow',
                onClick: (event) => event.stopPropagation(),
              },
              (pin.tags ?? []).length > 0
                ? h(
                    'div',
                    { className: 'tagrow-head' },
                    '点下面带 ✕ 的标签可以删除它',
                  )
                : null,
              (pin.tags ?? []).length > 0
                ? h(
                    'div',
                    { className: 'tagrow-chips' },
                    (pin.tags ?? []).map((tag) =>
                      h(
                        'button',
                        {
                          key: `edit-${tag}`,
                          type: 'button',
                          className: 'tag',
                          title: `删除 #${tag}`,
                          onClick: (event) => {
                            // Keep the editor's input focused while the chip handles
                            // its own click, so removal cannot be read as a blur.
                            event.preventDefault();
                            onTagChange('remove', tag);
                          },
                        },
                        `#${tag} ✕`,
                      ),
                    ),
                  )
                : null,
              h('input', {
                autoFocus: true,
                value: draft,
                placeholder: (pin.tags ?? []).length > 0 ? '再加标签，回车' : '标签，回车',
                role: 'combobox',
                'aria-autocomplete': 'list',
                'aria-expanded': suggestRows.length > 0 ? 'true' : 'false',
                'aria-controls': `dsh-pins-suggest-${pin.id}`,
                'aria-activedescendant':
                  active >= 0 && suggestRows[active] ? `dsh-pins-suggest-${pin.id}-${active}` : undefined,
                onChange: (event) => {
                  setDraft(event.target.value);
                  setActive(-1);
                  setMoved(false);
                  setListClosed(false);
                  // Belt and braces: some IMEs commit without a compositionend we can see.
                  if (event.nativeEvent?.isComposing !== true) setComposing(false);
                },
                onCompositionStart: () => {
                  setComposing(true);
                  setFrozenRows(suggestRows);
                },
                onCompositionEnd: () => setComposing(false),
                onBlur: (event) => {
                  // Leaving the box closes the editor: a box that stays open but cannot be
                  // typed into reads as a broken control. A blur into another control of the
                  // same card (the tag toggle, the chips) is not "leaving" — those keep the
                  // editor open on purpose, and a row click prevents the default of
                  // mousedown, so it never blurs at all.
                  const next = event.relatedTarget;
                  if (next && event.currentTarget.closest('.dsh-pins-card')?.contains(next)) return;
                  if (!managing) return;
                  setDraft('');
                  setActive(-1);
                  setMoved(false);
                  setListClosed(false);
                  cardState?.toggleManage?.(pin.id);
                },
                onKeyDown: (event) =>
                  tagKeyDown(event, {
                    rows: suggestRows,
                    active,
                    moved,
                    listClosed,
                    onActive: setActive,
                    onMoved: setMoved,
                    onCloseList: setListClosed,
                    onSubmit: applyTag,
                    onEscape: () => {
                      setDraft('');
                      cardState?.toggleManage?.(pin.id);
                    },
                  }),
              }),
              h(TagSuggest, {
                idPrefix: `dsh-pins-suggest-${pin.id}`,
                rows: suggestRows,
                active,
                maxRows: SUGGEST_ROWS_PANEL,
                onPick: applyTag,
                onHover: setActive,
              }),
              normalizeTag(draft) !== '' && !listClosed
                ? h(
                    'button',
                    {
                      type: 'button',
                      className: 'dsh-pins-create',
                      tabIndex: -1,
                      title: `创建新标签 #${normalizeTag(draft)}（回车也可以）`,
                      onMouseDown: (event) => {
                        event.preventDefault();
                        applyTag();
                      },
                    },
                    `创建 #${normalizeTag(draft)}`,
                  )
                : null,
              h(TagManager, {
                title: '管理这个片段的标签',
                tags: pin.tags ?? [],
                countOf: () => 0,
                onDelete: (tag) => onTagChange('remove', tag),
                hint: '点标签名或右侧垃圾桶都能删除这个标签',
                testId: 'pin-tag-manager',
              }),
            )
          : null,
      );
    }

    /**
     * Hover-intent timings, in ms.
     *
     * The list is dense (cards are ~6px apart), so entering on pointer-over fires
     * while the pointer merely crosses a card on its way somewhere else. A short
     * dwell to open and a longer grace to close is what keeps a diagonal mouse move
     * from cascading through the list.
     */
    const HOVER_OPEN_DELAY = 120;
    const HOVER_CLOSE_DELAY = 160;
    /** After the list scrolls, hover is inert briefly: otherwise cards open and close under a resting pointer. */
    const HOVER_SCROLL_QUIET = 150;

    /**
     * Scroll the nearest scrollable ancestor so that `node` sits near its top.
     *
     * Used by **both** "put this card under the user's eyes" paths — clicking a composer
     * chip, and pinning a new passage — because emphasis applied to a card outside the
     * viewport is emphasis nobody sees. The two paths used to differ: the chip scrolled and
     * pulsed, the new pin only pulsed, so a passage that landed below the fold looked as if
     * nothing had happened at all.
     */
    function scrollCardIntoView(node) {
      let scroller = node.parentElement;
      while (scroller) {
        if (scroller.scrollHeight - scroller.clientHeight > 8) {
          const overflowY = window.getComputedStyle(scroller).overflowY;
          if (overflowY === 'auto' || overflowY === 'scroll') break;
        }
        scroller = scroller.parentElement;
      }
      if (!scroller) return;
      const top =
        scroller.scrollTop + (node.getBoundingClientRect().top - scroller.getBoundingClientRect().top) - 8;
      try {
        scroller.scrollTo({ top: Math.max(0, top), behavior: 'smooth' });
      } catch {
        scroller.scrollTop = Math.max(0, top);
      }
    }

    /**
     * Build the pin list.
     *
     * The hover behaviour lives here rather than in each card because "one expanded
     * card at a time" is a property of the list: the card that opens asks this owner
     * to open, and the owner closes whatever was open before.
     *
     * The context is closed over rather than read from props: the Sidebar's tab
     * body receives session-standard props only, and jumping back needs the Session
     * controller to page history when the target is not mounted yet.
     */
    function createPinsPanel(context) {
      return function PinsPanel(props) {
      const sessionId = props?.sessionId ?? null;
      const isCurrent = props?.current === true;
      const [tick, setTick] = React.useState(0);
      const [mode, setMode] = React.useState(() => store.getMode());
      /**
       * Search text and tag filter, kept **per view**.
       *
       * These were one pair of states shared by both views, so a tag picked while looking at
       * 「全部」 silently narrowed 「本对话」. Because the pill row is scoped to each view's own
       * passages, the carried-over tag can even be one this view does not offer — an empty
       * list whose cause is on a screen you are not looking at. The two views offer the same
       * features; they no longer inherit each other's filters.
       */
      const [viewFilters, setViewFilters] = React.useState(() => ({
        session: { query: '', tags: new Set() },
        all: { query: '', tags: new Set() },
      }));
      const filter = viewFilters[mode] ?? viewFilters.session;
      const query = filter.query;
      const tagFilter = filter.tags;

      /** Patch the current view's filter only: `mode` is captured, so a switch cannot cross. */
      const updateFilter = React.useCallback(
        (patch) => {
          setViewFilters((current) => {
            const forMode = current[mode] ?? { query: '', tags: new Set() };
            return { ...current, [mode]: { ...forMode, ...patch(forMode) } };
          });
        },
        [mode],
      );
      const setQuery = React.useCallback((value) => updateFilter(() => ({ query: value })), [updateFilter]);
      const setTagFilter = React.useCallback(
        (next) => updateFilter((forMode) => ({ tags: typeof next === 'function' ? next(forMode.tags) : next })),
        [updateFilter],
      );
      const [notice, setNotice] = React.useState('');
      const [noticeIsError, setNoticeIsError] = React.useState(false);
      const noticeTimer = React.useRef(0);
      /** Answers already produced for one gesture; a retried request must not paste twice. */
      const handledRequests = React.useRef(new Map());
      const [sort, setSort] = React.useState(() => store.getSort());
      /** Whether the standalone-tag row under the tools is open. */
      const [creating, setCreating] = React.useState(false);
      /** Session groups the user folded shut, and the one a search result just revealed. */
      const [collapsed, setCollapsed] = React.useState(() => new Set());
      const [pulseId, setPulseId] = React.useState(null);
      const groupRefs = React.useRef({});

      // Which card is expanded, and which expanded card is in its tag editor. Two
      // ids rather than one "state" so the editor survives a re-render of the list.
      const [openId, setOpenId] = React.useState(null);
      const [manageId, setManageId] = React.useState(null);
      const [hoverInert, setHoverInert] = React.useState(false);
      const hovers = React.useRef({ open: null, close: null });

      const clearHoverTimers = React.useCallback(() => {
        if (hovers.current.open !== null) window.clearTimeout(hovers.current.open);
        if (hovers.current.close !== null) window.clearTimeout(hovers.current.close);
        hovers.current.open = null;
        hovers.current.close = null;
      }, []);

      const closeExpanded = React.useCallback(() => {
        clearHoverTimers();
        setOpenId(null);
        setManageId(null);
      }, [clearHoverTimers]);

      const cardState = React.useMemo(
        () => ({
          isOpen: (id) => openId === id,
          isManaging: (id) => manageId === id,
          /**
           * A card asks to open on hover. Refused while another card is being edited:
           * taking the editor away because the pointer travelled across the list is
           * exactly the failure the sticky rule exists to prevent.
           */
          requestOpen: (id) => {
            if (hoverInert || manageId !== null) return;
            if (hovers.current.close !== null) {
              window.clearTimeout(hovers.current.close);
              hovers.current.close = null;
            }
            if (openId === id || hovers.current.open !== null) return;
            hovers.current.open = window.setTimeout(() => {
              hovers.current.open = null;
              setOpenId(id);
            }, HOVER_OPEN_DELAY);
          },
          requestClose: (id) => {
            if (manageId === id) return;
            if (hovers.current.open !== null) {
              window.clearTimeout(hovers.current.open);
              hovers.current.open = null;
            }
            if (openId !== id || hovers.current.close !== null) return;
            hovers.current.close = window.setTimeout(() => {
              hovers.current.close = null;
              setOpenId((current) => (current === id ? null : current));
            }, HOVER_CLOSE_DELAY);
          },
          /** Click inside an expanded card alternates between reading and editing. */
          toggleManage: (id) => {
            clearHoverTimers();
            setOpenId(id);
            setManageId((current) => (current === id ? null : id));
          },
          /** Put the whole list back to its collapsed state; `Esc` and panel-level affordances use it. */
          collapseAll: () => {
            clearHoverTimers();
            setOpenId(null);
            setManageId(null);
          },
          manage: (id) => {
            clearHoverTimers();
            setOpenId(id);
            setManageId(id);
          },
          scrollQuiet: () => {
            clearHoverTimers();
            setHoverInert(true);
            window.setTimeout(() => setHoverInert(false), HOVER_SCROLL_QUIET);
          },
        }),
        [openId, manageId, hoverInert, clearHoverTimers],
      );

      React.useEffect(() => clearHoverTimers, [clearHoverTimers]);

      /**
       * Insert a quote block into the composer.
       *
       * The composer accepts text through a revision-guarded span, so the insertion is
       * a capture-then-insert pair; `insertText` returns false when the draft changed in
       * between or submission locked the editor, which is worth trying once more rather
       * than silently dropping the quote.
       *
       * @returns `{ ok, message }` — a failure carries the reason the caller shows.
       */
      const insertIntoComposer = React.useCallback(
        (markdown) => {
          const actions = props?.inputActions;
          if (!actions || typeof actions.insertText !== 'function') {
            return { ok: false, message: '当前没有可用的输入框（右栏可能没有绑定到对话）' };
          }
          for (let attempt = 0; attempt < 2; attempt += 1) {
            try {
              const span = typeof actions.captureInsertion === 'function' ? actions.captureInsertion() : undefined;
              if (span === undefined || span === null) continue;
              if (actions.insertText(markdown, span) === true) return { ok: true };
            } catch (error) {
              console.error('[dsh-pins] 写入输入框失败', error);
              return { ok: false, message: String(error?.message ?? error) };
            }
          }
          return { ok: false, message: '输入框正在提交或草稿已变化，没能插入' };
        },
        [props?.inputActions],
      );

      // The floating bar lives at root scope, where the composer's actions do not exist,
      // so it asks the panel to insert on its behalf and the panel answers by token.
      React.useEffect(() => {
        /**
         * Answer the bar's readiness ping.
         *
         * The bar has to know a panel exists before it hands over a quote, because a quote
         * sent to a panel that is still mounting is heard by nobody — and retrying the quote
         * itself could insert it twice. A ping carries no payload, so a late answer is inert.
         */
        const onPing = () =>
          PINS_EVENTS.dispatchEvent(new CustomEvent('panel-ready', { detail: { sessionId } }));
        const onRequest = async (event) => {
          const detail = event.detail ?? {};
          const requestId = typeof detail.requestId === 'string' ? detail.requestId : '';
          // Every answer says which Session produced it, so the bar can ignore a refusal
          // from a panel that is merely still mounted for another conversation.
          const reply = (payload) => {
            PINS_EVENTS.dispatchEvent(
              new CustomEvent('quote-done', {
                detail: { token: detail.token, requestId, sessionId, ...payload },
              }),
            );
          };
          const answer = (payload) => {
            if (requestId !== '') {
              handledRequests.current.set(requestId, payload);
              if (handledRequests.current.size > 20) {
                handledRequests.current.delete(handledRequests.current.keys().next().value);
              }
            }
            reply(payload);
          };
          // This panel can only act on its own Session: `insertIntoComposer` writes into this
          // panel's editor and `store.add` files the pin under this panel's id. A kept-mounted
          // tab that has not followed a Session switch therefore did both in the wrong place —
          // the quote landed in a composer nobody could see, and the pin surfaced under the
          // other conversation's title. Refuse, so the bar waits for a panel that matches.
          const wanted = typeof detail.sessionId === 'string' ? detail.sessionId : '';
          if (wanted !== '' && wanted !== sessionId) {
            // Deliberately `reply`, not `answer`: a refusal is not a handled request, so it
            // is neither replayed nor remembered — the retry must still reach the right panel.
            reply({
              ok: false,
              reason: 'session-mismatch',
              message: '右侧栏还停在另一个会话上（切回该会话，或关掉再打开「固定片段」）',
            });
            return;
          }
          // The same gesture arrives twice when the bar retries a slow answer. Replaying the
          // recorded outcome keeps that retry from inserting a second copy of the passage.
          if (requestId !== '' && handledRequests.current.has(requestId)) {
            reply(handledRequests.current.get(requestId));
            return;
          }
          try {
            // "Quote and pin" is one gesture: the pin is written first, so a quote that
            // fails to insert still leaves the passage in the panel rather than nowhere.
            if (detail.alsoPin === true && sessionId) {
              // Identity, not proximity: a different passage in the same message must get
              // its own pin instead of lending its tag to the previous one.
              const sessionAnchor = { ...(detail.anchor ?? {}), sessionId: String(sessionId) };
              const existing = findExistingPin(store, sessionId, sessionAnchor);
              let record = existing ?? null;
              if (!existing) {
                const plan = planMerge(store.list(sessionId), sessionAnchor);
                if (plan.kind === 'refuse') {
                  PINS_EVENTS.dispatchEvent(new CustomEvent('chip-reveal', { detail: { pinId: plan.blocked.id } }));
                  reply({
                    ok: false,
                    reason: 'overlap',
                    message: '这段和已固定的片段重叠（已在右侧标出那一条）：先取消那一条，再固定这段',
                  });
                  return;
                }
                if (plan.kind === 'contained') {
                  // Already covered by a longer pin: the passage is pinned, so only the quote
                  // remains — and a tag still has somewhere to go.
                  record = plan.pin;
                } else if (plan.kind === 'merge') {
                  const merged = commitMerge(sessionId, plan, detail.anchor);
                  if (!merged) {
                    reply({ ok: false, reason: 'stale', message: '原文刚刚变了，没有合并：请重新选择这一段' });
                    return;
                  }
                  record = merged.record;
                } else {
                  record = store.add(
                    sessionId,
                    { text: detail.text ?? '', tags: [], anchor: sessionAnchor },
                    readSessionTitle(context, sessionId),
                  );
                }
              }
              if (detail.tag && record) store.addTag(sessionId, record.id, detail.tag);
              scheduleMarkers(false);
            }
            // A batch request carries the finished markdown (several quote blocks); a
            // single quote still arrives as text + origin and is wrapped here.
            const markdown =
              typeof detail.markdown === 'string'
                ? detail.markdown
                : buildQuote(detail.text ?? '', detail.origin || '');
            const outcome = insertIntoComposer(markdown);
            if (outcome.ok) {
              answer({ ok: true });
              return;
            }
            // Last resort: hand the text over rather than losing it — and report a copy only
            // when the write actually resolved. `void navigator.clipboard.writeText(...)`
            // rejects asynchronously, so the old code announced a copy that never happened.
            try {
              await navigator.clipboard.writeText(markdown);
              answer({ ok: true, viaClipboard: true });
            } catch (error) {
              console.warn('[dsh-pins] 写剪贴板失败', error);
              answer({ ok: false, reason: 'clipboard', message: `${outcome.message}；也没能写入剪贴板` });
            }
          } catch (error) {
            console.error('[dsh-pins] 引用处理失败', error);
            answer({ ok: false, reason: 'failed', message: String(error?.message ?? error) });
          }
        };
        PINS_EVENTS.addEventListener('panel-ping', onPing);
        PINS_EVENTS.addEventListener('quote-req', onRequest);
        return () => {
          PINS_EVENTS.removeEventListener('panel-ping', onPing);
          PINS_EVENTS.removeEventListener('quote-req', onRequest);
        };
      }, [insertIntoComposer, sessionId, context]);

      // A chip in the composer asked for the passage it was made from.
      //
      // The pulse and the scroll are applied to the card's own DOM node rather than through
      // render state: this is one decoration with a lifetime of one animation, and putting
      // it in state would add a prop to every card in both views for it. React only rewrites
      // `className` when that prop changes, and it is a constant, so the class survives the
      // re-renders a hover would cause.
      React.useEffect(() => {
        const onReveal = (event) => {
          const pinId = String(event.detail?.pinId ?? '');
          if (pinId === '') return;
          let node = null;
          for (const candidate of document.querySelectorAll('.dsh-pins-card')) {
            if (candidate.getAttribute('data-pin-id') === pinId) {
              node = candidate;
              break;
            }
          }
          if (!node) {
            // Found by identity, not by luck: say why it is not on screen instead of
            // scrolling somewhere else and calling it a jump.
            announce('这条固定片段不在当前列表里（可能被搜索、标签筛选或折叠挡住了）', 'error');
            return;
          }
          scrollCardIntoView(node);
          node.classList.add('is-pulse');
          window.setTimeout(() => node.classList.remove('is-pulse'), 1600);
        };
        PINS_EVENTS.addEventListener('chip-reveal', onReveal);
        return () => PINS_EVENTS.removeEventListener('chip-reveal', onReveal);
      }, []);

      // A pin that was just created flashes once where it landed. A panel opened by
      // that same action mounts after the event, so the newest id is also checked here
      // on mount. The card's own node carries the class, exactly like the chip reveal
      // above, which keeps every card free of a per-render "am I new" prop.
      React.useEffect(() => {
        let frame = 0;
        let timer = 0;
        const flashCard = (pinId) => {
          let tries = 0;
          const paint = () => {
            let node = null;
            for (const candidate of document.querySelectorAll('.dsh-pins-card')) {
              if (candidate.getAttribute('data-pin-id') === pinId) {
                node = candidate;
                break;
              }
            }
            if (!node) {
              // Still rendering, or hidden by a search / tag filter / a folded group. The
              // window is generous because this action usually opens the panel, so the card
              // cannot exist yet. Giving up silently is what made a working pin look like a
              // broken animation.
              if (tries < 90) {
                tries += 1;
                frame = window.requestAnimationFrame(paint);
              } else {
                console.info('[dsh-pins] 新固定的卡片不在列表里（可能被筛选/折叠挡住，或列表停在别的对话）', pinId);
                announce('刚固定的片段没有出现在当前列表里（可能被搜索、标签筛选或折叠挡住了）', 'info');
              }
              return;
            }
            // Scroll first, then pulse: emphasis applied outside the viewport is invisible.
            scrollCardIntoView(node);
            console.info('[dsh-pins] 新卡片已滚到视口并闪烁', pinId);
            node.classList.add('is-fresh');
            window.clearTimeout(timer);
            timer = window.setTimeout(() => node.classList.remove('is-fresh'), 1300);
          };
          paint();
        };
        const onAdded = (event) => {
          const pinId = String(event.detail?.pinId ?? '');
          if (pinId !== '') flashCard(pinId);
        };
        PINS_EVENTS.addEventListener('pin-added', onAdded);
        if (lastPinAdded !== null && Date.now() - lastPinAdded.at < 2000) flashCard(lastPinAdded.pinId);
        return () => {
          PINS_EVENTS.removeEventListener('pin-added', onAdded);
          window.cancelAnimationFrame(frame);
          window.clearTimeout(timer);
        };
      }, []);

      /**
       * Put one passage into the composer, from whichever view the card was in.
       *
       * The quote lands in the conversation currently on screen — that is the only composer
       * the panel can reach — while the origin line names the passage's **own** conversation,
       * so a quote taken from 「全部」 stays traceable to where it came from.
       */
      const quotePin = React.useCallback(
        (target, ownerSessionId) => {
          const owner = String(ownerSessionId ?? sessionId ?? '');
          const origin = pinOrigin(target, readSessionTitle(context, owner));
          void requestQuote(
            // The insertion target is the conversation on screen (this panel's Session),
            // not the passage's owner: a pin from another conversation can be quoted here
            // too, and its own conversation still travels in the origin line. Addressing
            // the owner made every quote from a foreign group in 「全部」 fail with a
            // "still on another conversation" refusal.
            { ...target.anchor, sessionId: sessionId || owner },
            target.anchor?.rawQuote ?? target.text ?? '',
            origin,
            false,
          ).then((outcome) => {
            if (outcome.viaClipboard) announce('没有可用的输入框，已把引用复制到剪贴板');
            else if (outcome.ok) announce('已把引用放进输入框');
            else announce(`引用失败：${outcome.message ?? outcome.reason ?? '未知原因'}`, 'error');
          });
        },
        [context, sessionId],
      );

      /**
       * Tag edits from either view, addressed to the passage's own conversation.
       *
       * 「全部」 used to hand every card `() => false`, and that did not make the cards
       * read-only — the tag editor still opened on a click. It only made every edit fail:
       * adding a tag answered 「已经有 #x 这个标签了」 for a tag the passage never had. A
       * control that opens and then lies is worse than one that is absent.
       */
      const changeTag = React.useCallback(
        (target, ownerSessionId, action, tag) => {
          const owner = String(ownerSessionId ?? sessionId ?? '');
          if (action === 'add') {
            const added = store.addTag(owner, target.id, tag);
            if (added) announce(`已加标签 #${tag}`);
            return added;
          }
          const removed = store.removeTag(owner, target.id, tag);
          if (removed) announce(`已删除标签 #${tag}`);
          return removed;
        },
        [sessionId],
      );

      // The turn outline is how a jump pages history to a turn that is not loaded:
      // it carries each turn's `turn/start` seq. It arrives through the slot standard
      // kit, so it is published for the frame-wide jump code to use.
      const projection = typeof props?.useProjection === 'function' ? props.useProjection : null;
      const turnOutline = projection ? projection('turnOutline') : undefined;
      React.useEffect(() => {
        setTurnSeqProvider((id, turn) => {
          if (id !== sessionId || !Array.isArray(turnOutline)) return 0;
          const entry = turnOutline.find((row) => row?.turn === turn);
          return Number.isFinite(entry?.seq) && entry.seq > 0 ? entry.seq : 0;
        });
        return () => setTurnSeqProvider(null);
      }, [sessionId, turnOutline]);

      const toggleTagFilter = React.useCallback(
        (tag, count) => {
          // A tag with no pins cannot match anything, so filtering by it would show an empty
          // list and read as a broken control. Say why instead of doing nothing — but still
          // allow clearing a filter that is already on.
          if (count === 0 && !tagFilter.has(tag)) {
            announce(`标签 #${tag} 还没有对应片段：先给片段加上它，再按标签筛选`, 'info');
            return;
          }
          setTagFilter((current) => {
            const next = new Set(current);
            if (next.has(tag)) next.delete(tag);
            else next.add(tag);
            return next;
          });
        },
        [setTagFilter, tagFilter],
      );

      const matchesTags = React.useCallback(
        (pin) => {
          if (tagFilter.size === 0) return true;
          const carried = pin.tags ?? [];
          for (const tag of tagFilter) if (carried.includes(tag)) return true;
          return false;
        },
        [tagFilter],
      );

      React.useEffect(() => store.subscribe(() => setTick((value) => value + 1)), []);
      // Marking outcomes arrive from the frame-wide watcher, not from the store.
      React.useEffect(() => {
        const onMarkers = () => setTick((value) => value + 1);
        PINS_EVENTS.addEventListener('markers', onMarkers);
        return () => PINS_EVENTS.removeEventListener('markers', onMarkers);
      }, []);
      // Renaming a Session must land here: the title is a projection the Host
      // broadcasts, and `tick` re-reads it on the next render.
      React.useEffect(
        () => subscribeSessionTitle(context, sessionId, () => setTick((value) => value + 1)),
        [context, sessionId],
      );
      React.useEffect(() => {
        const onFilter = (event) => toggleTagFilter(String(event.detail ?? ''));
        const onNotice = (event) => {
          // Notices raised by the bar are shown beside the selection instead; showing
          // them twice would make both surfaces feel unreliable.
          if (event.detail?.surface === 'floating') return;
          // A bare string is accepted too: one dispatch site used `detail: '...'`, and the
          // `detail.text` read turned it into an empty notice, so the click said nothing
          // at all. Tolerating both shapes means that class of mistake can only ever be
          // wordy, never silent.
          const detail = event.detail;
          // Timed confirmations and untimed errors share the surface: an error here is
          // the only account of a click that did nothing, so it waits for the user.
          window.clearTimeout(noticeTimer.current);
          setNotice(typeof detail === 'string' ? detail : String(detail?.text ?? ''));
          const isError = typeof detail === 'object' && detail !== null && detail.kind === 'error';
          setNoticeIsError(isError);
          if (!isError) noticeTimer.current = window.setTimeout(() => setNotice(''), 3600);
        };
        PINS_EVENTS.addEventListener('filter', onFilter);
        PINS_EVENTS.addEventListener('notice', onNotice);
        return () => {
          PINS_EVENTS.removeEventListener('filter', onFilter);
          PINS_EVENTS.removeEventListener('notice', onNotice);
        };
      }, [toggleTagFilter]);

      // A status that flips after a minute of retrying (the @ source gave up) has to be able
      // to redraw the panel, or the warning would sit there invisible until something else
      // happened to change state.
      React.useEffect(() => {
        const onStatus = () => setTick((value) => value + 1);
        PINS_EVENTS.addEventListener('status', onStatus);
        return () => PINS_EVENTS.removeEventListener('status', onStatus);
      }, []);

      // Manager order: most used first, so the labels worth curating are on top.
      // The counts are folded once per store version rather than per render, because
      // the overview scope spans every Session.
      const tags = React.useMemo(() => {
        const counts = new Map();
        const count = (tag) => counts.get(tag) ?? 0;
        if (mode === 'all') {
          for (const [id, entry] of store.sessions()) {
            for (const pin of entry.pins ?? []) {
              for (const tag of pin.tags ?? []) counts.set(tag, count(tag) + 1);
            }
          }
          // Standalone tags belong to the overview only: 「本对话」 counts what this
          // conversation actually holds, and a name nothing here uses would be noise. The
          // zero counts are kept so the manager can say "saved, not used yet" instead of
          // hiding the name the user just created.
          for (const tag of store.extraTags()) if (!counts.has(tag)) counts.set(tag, 0);
        } else if (sessionId) {
          for (const pin of store.list(sessionId)) {
            for (const tag of pin.tags ?? []) counts.set(tag, count(tag) + 1);
          }
        }
        return [...counts.keys()]
          .sort((left, right) => count(right) - count(left) || left.localeCompare(right, 'zh-Hans-CN'))
          .map((tag) => ({ tag, count: count(tag) }));
      }, [mode, sessionId, tick]);

      const visible = React.useMemo(() => {
        if (!sessionId) return [];
        return store.list(sessionId).filter((pin) => matchesQuery(pin, query) && matchesTags(pin));
      }, [sessionId, query, matchesTags, tick]);

      // The overview honours the same filters as the per-Session list: search and
      // tag both narrow it, and the counts shown are the surviving ones. The rows inside
      // each group follow the chosen order, so the 「⇅」 button means something here too.
      const overview = React.useMemo(() => {
        if (mode !== 'all') return [];
        return store
          .sessions()
          .map(([id, entry]) => [
            id,
            entry,
            sortPins(
              entry.pins.filter((pin) => matchesQuery(pin, query) && matchesTags(pin)),
              sort,
            ),
          ])
          .filter(([, , pins]) => pins.length > 0);
      }, [mode, query, matchesTags, sort, tick]);

      /**
       * Sessions whose *name* matches the search.
       *
       * Only the overview searches names. The per-Session view once listed other
       * conversations' names while still showing only its own pins, which is a promise
       * the view cannot keep: if a name is reachable there, its contents should be too,
       * and once it lists everything it *is* the overview. Each view therefore owns one
       * job — this one manages this conversation, that one manages all of them — and the
       * search box follows the same rule.
       *
       * A name is not a pin, so a name hit never claims a pin matched; the row says
       * plainly that it is a conversation.
       */
      const nameMatches = React.useMemo(() => {
        if (mode !== 'all' || query === '') return [];
        const found = [];
        for (const [id, entry] of store.sessions()) {
          const title = readSessionTitle(context, id) || entry?.title || '';
          if (title.trim() !== '' && matchesText(title, query)) found.push({ id, title: title.trim() });
        }
        return found.slice(0, 12);
      }, [mode, query, tick, context]);

      /**
       * Sessions whose *name* matched, kept as their own groups.
       *
       * Without this a name hit led nowhere: the groups are built from the pins the search
       * matched, so a conversation whose name matched had every pin filtered out and the
       * group was never rendered — the jump scrolled to something that did not exist. A
       * name match therefore keeps the whole Session, and the group says why it is there.
       */
      const nameHitGroups = React.useMemo(() => {
        if (mode !== 'all' || nameMatches.length === 0) return [];
        const seen = new Set(overview.map(([id]) => id));
        const groups = [];
        for (const match of nameMatches) {
          if (seen.has(match.id)) continue;
          const entry = store.sessions().find(([id]) => id === match.id)?.[1];
          const pins = sortPins((entry?.pins ?? []).filter(matchesTags), sort);
          if (pins.length > 0) groups.push([match.id, { title: match.title, pins, byName: true }]);
        }
        return groups;
      }, [mode, nameMatches, overview, matchesTags, sort, tick]);

      const overviewCount = React.useMemo(
        () => overview.reduce((total, [, , pins]) => total + pins.length, 0),
        [overview],
      );

      // Selection and summary assets are module-level; the panel subscribes instead of owning
      // their state, because the panel is unmounted while they must survive.
      const [, setSelectionTick] = React.useState(0);
      React.useEffect(() => subscribeSelection(() => setSelectionTick((value) => value + 1)), []);
      const [, setSummaryTick] = React.useState(0);
      React.useEffect(() => summaryStore.subscribe(() => setSummaryTick((value) => value + 1)), []);
      React.useEffect(() => {
        const onCreated = () => switchMode('summaries');
        PINS_EVENTS.addEventListener('summary-created', onCreated);
        return () => PINS_EVENTS.removeEventListener('summary-created', onCreated);
      }, []);

      const [, setModelTick] = React.useState(0);
      const modelsNow = readModelsState();
      // One-shot override: the dropdown picks the model for THIS run only. The default model
      // is chosen in settings and persisted; changing it here must not move that default.
      const [runModelId, setRunModelId] = React.useState('');
      React.useEffect(() => {
        const onChange = () => {
          const next = readModelsState();
          // The one-shot override names a model by id; if that model was deleted, fall back to
          // the default instead of sending a stale id to the next generation.
          setRunModelId((current) => (current !== '' && !next.items.some((model) => model.id === current) ? '' : current));
          setModelTick((value) => value + 1);
        };
        PINS_EVENTS.addEventListener('models-changed', onChange);
        return () => PINS_EVENTS.removeEventListener('models-changed', onChange);
      }, []);
      const selecting = selectionActive();
      // The rows still behind the selection, in the order they were ticked. The hidden
      // count is derived after the view is known: it is what keeps a search/tag filter
      // from quietly widening a batch action beyond what the user can see.
      const selectedEntries = selectedPinEntries();

      /**
       * Open the confirmation dialog for one batch action over the current selection.
       *
       * The entries are snapshotted here, not read inside the dialog: the modal must list
       * and execute the same pins even if the selection changes behind it. A batch quote
       * targets this panel's conversation — the only composer on screen — while every
       * entry keeps its own origin line in the inserted text.
       */
      const openBatch = (kind) => {
        const rows = selectedPinEntries();
        if (rows.length === 0) {
          announce('先勾选片段，再执行批量操作', 'error');
          return;
        }
        const entries = rows.map(({ sessionId: owner, entry, pin }) => {
          const title = readSessionTitle(context, owner) || entry?.title || '';
          const text = pin.anchor?.rawQuote || pin.text || '';
          return {
            sessionId: owner,
            pinId: pin.id,
            origin: pinOrigin(pin, title),
            excerpt: text.replace(/\s+/g, ' ').trim().slice(0, 120),
            text,
            tags: Array.isArray(pin.tags) ? pin.tags.slice() : [],
          };
        });
        // The panel is mounted while its dialog is open; if the right column is closed
        // from a shortcut mid-confirmation, reopening the tab lets the retry find the
        // composer. Same wake-up contract as the floating bar's quote action.
        const wake = () => {
          let service = null;
          try {
            service = context?.get?.('sidebarRight') ?? null;
          } catch (error) {
            console.error('[dsh-pins] 取 sidebarRight 失败', error);
          }
          if (!service || typeof service.openTab !== 'function') {
            return '右侧栏服务不可用，请从右栏手动打开「固定片段」';
          }
          try {
            service.openTab(TAB_KIND);
            return '';
          } catch (error) {
            console.error('[dsh-pins] openTab 失败', error);
            return `打不开右侧栏：${String(error?.message ?? error)}`;
          }
        };
        openBatchDialog({ kind, entries, sessionId, wake });
      };

      const generateSummary = () => {
        const entries = selectedPinEntries();
        if (entries.length === 0) {
          announce('先勾选几条片段，再生成总结', 'error');
          return;
        }
        const sources = entries.map(({ sessionId: owner, entry, pin }) => {
          const text = pin.text ?? pin.anchor?.rawQuote ?? '';
          return {
            sessionId: owner,
            pinId: pin.id,
            sessionTitle: readSessionTitle(context, owner) || entry?.title || '',
            turn: pin.anchor?.turn ?? 0,
            text,
            excerpt: text.slice(0, MAX_SUMMARY_EXCERPT),
            capturedAt: Date.now(),
          };
        });
        const prompt = buildSummaryPrompt(
          readPromptTemplate(),
          sources.map((source) => ({ sessionTitle: source.sessionTitle, turn: source.turn, text: source.text })),
        );
        if (modelReady(runModelId || modelsNow.selectedId)) {
          // Start before clearing anything: when the request cannot even be dispatched (model
          // deleted, prompt over budget, another task already running), the ticks must survive —
          // clearing them first is how one failed click costs the user the whole selection.
          const task = startSummaryTask(sources, prompt, runModelId || modelsNow.selectedId);
          if (!task) return;
          // The summaries view has no cards to carry ticks, so the switch clears them by
          // design; it happens only once the task is safely running. The task card lives in
          // that list with its own cancel button.
          switchMode('summaries');
          openSummaryModal({ kind: 'stream', taskId: task.id });
          return;
        }
        setSelectionActive(false);
        copyText(prompt, `已复制提示词（${sources.length} 条片段）`);
        openSummaryModal({ kind: 'paste', prompt, sources });
      };

      const switchMode = (next) => {
        setMode(next);
        store.setMode(next);
        // Selection is shared by the two list views (本对话 and 全部), so moving between
        // them keeps the ticks and the batch actions; switching conversations or filtering
        // can hide some, which the toolbar states explicitly. The summaries view has no
        // cards, so going there clears the selection.
        if (next === 'summaries') {
          setSelectionActive(false);
          setCreating(false);
        }
      };

      /**
       * Bring one Session's group into view inside the panel.
       *
       * This is deliberately *not* a Session switch. Clicking a name in the search results
       * is a request to look at that group here — to pin something in it or fix its tags —
       * and dragging the user out of the conversation they are reading would be a
       * different, more disruptive action than they asked for. So the panel widens to the
       * overview and scrolls; the main column never moves.
       */
      const revealSession = React.useCallback(
        (id) => {
          if (!id) return;
          const startedIn = mode;
          console.log('[dsh-pins] 会话名跳转：开始', { id, from: startedIn, rendered: Boolean(groupRefs.current[id]) });
          setMode('all');
          store.setMode('all');
          const scroll = (frames, waited) => {
            const node = groupRefs.current[id];
            if (!node) {
              // The overview has to exist before its geometry does: switch scope, then
              // measure. The wait is bounded so a group that never renders cannot spin.
              if (frames > 0) window.requestAnimationFrame(() => scroll(frames - 1, waited + 1));
              else console.error('[dsh-pins] 会话名跳转：目标分组始终没有渲染', { id, waited, mode });
              return;
            }
            // Find the scrollport by behaviour rather than by class name: a renamed class
            // would silently turn this into a no-op, and the container is whichever
            // ancestor actually scrolls.
            let scroller = node.parentElement;
            while (scroller) {
              if (scroller.scrollHeight - scroller.clientHeight > 8) {
                const overflowY = window.getComputedStyle(scroller).overflowY;
                if (overflowY === 'auto' || overflowY === 'scroll') break;
              }
              scroller = scroller.parentElement;
            }
            const target = scroller
              ? Math.max(
                  0,
                  scroller.scrollTop +
                    (node.getBoundingClientRect().top - scroller.getBoundingClientRect().top) -
                    8,
                )
              : 0;
            if (scroller) {
              try {
                scroller.scrollTo({ top: target, behavior: 'smooth' });
              } catch {
                scroller.scrollTop = target;
              }
            } else {
              // No scrollable ancestor: let the browser place it instead of giving up.
              try {
                node.scrollIntoView({ block: 'start' });
              } catch {
                /* nothing left to try, and the pulse below still shows where it is */
              }
            }
            console.log('[dsh-pins] 会话名跳转：已滚动', {
              id,
              found: Boolean(scroller),
              target: Math.round(target),
              scrollTop: scroller ? Math.round(scroller.scrollTop) : null,
            });
            setPulseId(id);
            window.setTimeout(() => setPulseId((current) => (current === id ? null : current)), 1500);
            // Say what happened on screen too: a jump that silently does nothing is the
            // one failure this feature must not have.
            announce(startedIn === 'all' ? '已定位到这个会话的分组' : '已切到「全部」并定位到这个会话的分组');
          };
          window.requestAnimationFrame(() => scroll(10, 0));
        },
        [mode],
      );

      // A failed write leaves the panel saying so until a write succeeds: state in
      // memory looks perfectly healthy, so silence here is the difference between a
      // user noticing and a user losing a session's worth of pins on refresh.
      const storage = store.storageStatus();

      // Sessions shown as their own groups, with the order the user chose inside each.
      // Built before the header because the header's bulk fold control reads them.
      const sessionGroups = React.useMemo(() => {
        if (mode !== 'all') return [];
        const groups = overview.map(([id, entry, pins]) => [
          id,
          { title: sessionLabel({ ...entry, liveTitle: readSessionTitle(context, id) }), pins, byName: false, collapsed: collapsed.has(id) },
        ]);
        for (const [id, group] of nameHitGroups) groups.push([id, { ...group, collapsed: collapsed.has(id) }]);
        return groups;
      }, [mode, overview, nameHitGroups, collapsed, context]);

      /**
       * Presence per group, derived at render time (never stored). Only 「全部」 can contain a
       * Session that is not on this machine.
       */
      const presenceById = React.useMemo(() => {
        const map = new Map();
        if (mode !== 'all') return map;
        for (const [id] of sessionGroups) map.set(id, sessionPresence(context, id));
        return map;
      }, [mode, sessionGroups, tick]);

      /**
       * Every pin the current view shows — the scope of its "全选" and of the hidden count.
       *
       * In 「全部」 that is every group's surviving pins (search + tag filters already
       * applied); in 「本对话」 it is the visible list. Folded groups still count: their
       * selection is shown on the group's own checkbox, so folding is not a way to
       * accidentally act on pins the header says nothing about.
       */
      const visibleViewIds = React.useMemo(() => {
        // Only selection needs this list; outside selection mode it would allocate one id
        // per visible pin on every render for nothing.
        if (!selecting) return [];
        if (mode === 'all') {
          const ids = [];
          for (const [, group] of sessionGroups) for (const pin of group.pins) ids.push(pin.id);
          return ids;
        }
        if (mode === 'session') return visible.map((pin) => pin.id);
        return [];
      }, [selecting, mode, sessionGroups, visible]);

      const visibleViewIdSet = React.useMemo(() => new Set(visibleViewIds), [visibleViewIds]);
      const hiddenSelected = selectedEntries.filter((row) => !visibleViewIdSet.has(row.pin.id)).length;
      const allVisibleSelected =
        visibleViewIds.length > 0 && visibleViewIds.every((id) => isSelectedId(id));


      const fold = (id) =>
        setCollapsed((current) => {
          const next = new Set(current);
          if (next.has(id)) next.delete(id);
          else next.add(id);
          return next;
        });

      /** Whether every listed group is folded, so the bulk control can offer the other way. */
      const allFolded = sessionGroups.length > 0 && sessionGroups.every(([id]) => collapsed.has(id));
      // The summary view's fixed action row shows the same numbers the list is filtered by.
      const summaryCountText = (() => {
        if (mode !== 'summaries') return '';
        const all = summaryStore.items();
        const searching = String(query ?? '').trim() !== '';
        return searching ? `${filterSummaries(all, query).length} / ${all.length} 条` : `${all.length} 条`;
      })();

      const header = h(
        'div',
        { className: 'hd' },
        tabTypeStatus.state === 'failed'
          ? h(
              'div',
              { className: 'storage-warn' },
              `右侧栏的标签类型没能注册：${tabTypeStatus.detail || '未知原因'}。固定仍然可用，但面板打不开。`,
            )
          : null,
        storage.ok === false ? h('div', { className: 'storage-warn' }, storage.error) : null,
        // The @ menu's row lives in another plugin's registry, so a failure to register is
        // invisible from here: no row appears, nothing on screen says why, and the user's
        // reasonable conclusion is that the feature was never built. That is how this
        // failure reached them the first time, so it says so here now.
        chipSourceStatus.state === 'failed'
          ? h(
              'div',
              { className: 'storage-warn' },
              `输入框 @ 菜单里的「固定片段」没能注册：${chipSourceStatus.detail || '未知原因'}。面板本身不受影响。`,
            )
          : null,
        h(
          'div',
          { className: 'tabs' },
          h('button', { type: 'button', 'data-on': mode === 'session' ? '' : undefined, onClick: () => switchMode('session') }, '本对话'),
          h('button', { type: 'button', 'data-on': mode === 'all' ? '' : undefined, onClick: () => switchMode('all') }, '全部'),
          h('button', { type: 'button', 'data-on': mode === 'summaries' ? '' : undefined, onClick: () => switchMode('summaries') }, '总结'),
        ),
        h(
          'div',
          { className: 'search' },
          h('input', {
            value: query,
            placeholder: mode === 'summaries' ? '搜索总结标题、正文或来源' : '搜索固定内容或标签',
            onChange: (event) => setQuery(event.target.value),
            onKeyDown: (event) => {
              if (event.key === 'Escape') {
                event.preventDefault();
                setQuery('');
              }
            },
          }),
          query !== ''
            ? h(
                'button',
                {
                  type: 'button',
                  className: 'clear',
                  title: '清除搜索',
                  'aria-label': '清除搜索',
                  onClick: () => setQuery(''),
                },
                '✕',
              )
            : null,
          h(
            'span',
            { className: 'count' },
            mode === 'summaries'
              ? null
              : mode === 'all'
                ? `${overviewCount} 条`
                : `${sessionId ? store.count(sessionId) : 0} 条`,
          ),
        ),
        selecting
          ? h(
              'div',
              { className: 'selbar' },
              h(
                'div',
                { className: 'selbar-row selbar-top' },
                h(
                  'span',
                  { className: 'selcount' },
                  `已选 ${selectedEntries.length}${hiddenSelected > 0 ? `（${hiddenSelected} 条不在当前视图）` : ''}`,
                ),
                h(
                  'button',
                  {
                    type: 'button',
                    className: 'tool',
                    disabled: visibleViewIds.length === 0,
                    title: allVisibleSelected
                      ? `取消勾选当前视图的 ${visibleViewIds.length} 条片段`
                      : `勾选当前视图的 ${visibleViewIds.length} 条片段`,
                    onClick: () => setSelectedIds(visibleViewIds, !allVisibleSelected),
                  },
                  allVisibleSelected ? '取消全选' : '全选',
                ),
                h('button', { type: 'button', className: 'tool', title: '退出选择模式', onClick: () => setSelectionActive(false) }, '取消'),
              ),
              h(
                'div',
                { className: 'selbar-row selbar-bulk' },
                h(
                  'button',
                  {
                    type: 'button',
                    className: 'tool',
                    disabled: selectedEntries.length === 0,
                    title: '给选中的片段加同一个标签（会先确认）',
                    onClick: () => openBatch('tag'),
                  },
                  h('span', { className: 'tool-icon' }, '#'),
                  '加标签',
                ),
                h(
                  'button',
                  {
                    type: 'button',
                    className: 'tool',
                    disabled: selectedEntries.length === 0,
                    title: '把选中的片段按勾选顺序引用到输入框（会先确认）',
                    onClick: () => openBatch('quote'),
                  },
                  h('span', { className: 'tool-icon' }, '❞'),
                  '引用',
                ),
                h(
                  'button',
                  {
                    type: 'button',
                    className: 'tool is-danger',
                    disabled: selectedEntries.length === 0,
                    title: '取消固定选中的片段（会先确认；不会删除原文）',
                    onClick: () => openBatch('unpin'),
                  },
                  h('span', { className: 'tool-icon' }, '✕'),
                  '取消固定',
                ),
              ),
              h(
                'div',
                { className: 'selbar-row selbar-summary' },
                h(
                  'select',
                  {
                    className: 'model-picker',
                    value: runModelId || modelsNow.selectedId,
                    title: '这次生成用哪个模型（不改默认）',
                    onChange: (event) => {
                      setRunModelId(event.target.value);
                      setModelTick((value) => value + 1);
                    },
                  },
                  modelsNow.items.length > 0
                    ? modelsNow.items.map((model) => h('option', { key: model.id, value: model.id }, model.name + (modelReady(model.id) ? '' : '（未配置）')))
                    : h('option', { value: '' }, '未配置模型'),
                ),
                h('button', { type: 'button', className: 'tool is-accent', onClick: generateSummary }, '生成总结'),
              ),
            )
          : mode === 'summaries'
            ? h(
                'div',
                { className: 'tools summary-tools' },
                h(
                  'button',
                  {
                    type: 'button',
                    className: 'tool is-accent',
                    title: '勾选片段，生成一条新的总结',
                    onClick: () => {
                      switchMode('all');
                      setSelectionActive(true);
                    },
                  },
                  h('span', { className: 'tool-icon' }, '＋'),
                  '新建总结',
                ),
                h('span', { className: 'count' }, summaryCountText),
              )
            : h(
          'div',
          { className: 'tools' },
          // Folding every group at once, the way a file tree does: with many Sessions,
          // working through them one header at a time is the slow way to get an overview.
          mode === 'all' && sessionGroups.length > 1
            ? h(
                'button',
                {
                  type: 'button',
                  className: 'tool',
                  title: allFolded ? '展开全部会话的片段' : '收起全部会话的片段，只看会话名',
                  onClick: () => setCollapsed(allFolded ? new Set() : new Set(sessionGroups.map(([id]) => id))),
                },
                h('span', { className: 'tool-icon' }, allFolded ? '⌄' : '⌃'),
                allFolded ? '全部展开' : '全部收起',
              )
            : null,
          h(
            'button',
            {
              type: 'button',
              className: 'tool',
              title: `${SORT_TITLES[sort]}（点一下换下一种）`,
              onClick: () => setSort(store.cycleSort()),
            },
            h('span', { className: 'tool-icon' }, '⇅'),
            SORT_LABELS[sort],
          ),
          h(
            'button',
            {
              type: 'button',
              className: 'tool',
              title: '进入选择模式：批量加标签、引用、取消固定，或生成总结',
              onClick: () => setSelectionActive(true),
            },
            h('span', { className: 'tool-icon' }, '⧉'),
            '选择',
          ),
          h(
            'button',
            {
              type: 'button',
              className: 'tool',
              title: '把当前视图（搜索 + 标签筛选的结果）导出成 markdown 提纲',
              onClick: () => {
                void exportOutline({
                  mode,
                  sessionId,
                  query,
                  tagFilter,
                  sort,
                  sessions: store.sessions(),
                  list: (id) => store.list(id),
                  titleOf: (id) => readSessionTitle(context, id),
                }).then((outcome) => announce(outcome.message, outcome.ok ? 'info' : 'error'));
              },
            },
            h('span', { className: 'tool-icon' }, '⤓'),
            '导出',
          ),
          // A name can be saved before any passage uses it — that is what makes "seed the
          // tags, then file the passages" a workable order.
          h(
            'button',
            {
              type: 'button',
              className: 'tool',
              title: creating ? '收起新建标签' : '新建一个还没有片段的标签',
              'aria-expanded': creating ? 'true' : 'false',
              // Keep the input from blurring on the way to this button: a blur would close
              // the row and the click would reopen it, which reads as a flicker.
              onMouseDown: (event) => event.preventDefault(),
              onClick: () => setCreating((value) => !value),
            },
            h('span', { className: 'tool-icon' }, '＋'),
            '标签',
          ),
        ),
        creating && mode !== 'summaries'
          ? h(TagCreator, {
              vocabulary: tagVocabulary(),
              onCreated: (name) => store.addExtraTag(name),
              onClose: () => setCreating(false),
            })
          : null,
        mode !== 'summaries' && tags.length > 0
          ? h(
              'div',
              { className: 'tagbar' },
              h(
                'div',
                { className: 'tagbar-chips' },
                tags.map(({ tag, count }) =>
                  h(
                    'span',
                    {
                      key: tag,
                      className: 'tag',
                      'data-on': tagFilter.has(tag) ? '' : undefined,
                      title: `筛选：#${tag}（${count} 条）`,
                      onClick: () => toggleTagFilter(tag, count),
                    },
                    `#${tag}`,
                  ),
                ),
              ),
              // Unfiltering one pill at a time is the wrong gesture when several are
              // selected, so the row carries a reset for the whole selection.
              tagFilter.size > 0
                ? h(
                    'button',
                    {
                      type: 'button',
                      className: 'tagbar-clear',
                      title: '清除标签筛选',
                      onClick: () => setTagFilter(new Set()),
                    },
                    `清除筛选 (${tagFilter.size})`,
                  )
                : null,
            )
          : null,
        mode !== 'summaries' && tags.length > 0
          ? h(PanelTagManager, {
              // Scope-aware: the overview manages tags of every Session, the
              // per-Session view only its own — deleting from here must not silently
              // reach into conversations the user is not looking at.
              title: mode === 'all' ? '管理全部标签' : '管理本对话标签',
              tags: tags.map((entry) => entry.tag),
              countOf: (tag) => tags.find((entry) => entry.tag === tag)?.count ?? 0,
              onDelete: (tag) => {
                const removed =
                  mode === 'all' ? store.removeTagEverywhere(undefined, tag) : sessionId ? store.removeTagEverywhere(sessionId, tag) : 0;
                // A name created standalone has no pin to strip it from, so it has to be
                // forgotten here or it would reappear on the very next render.
                const droppedExtra = store.removeExtraTag(tag);
                setTagFilter((current) => {
                  if (!current.has(tag)) return current;
                  const next = new Set(current);
                  next.delete(tag);
                  return next;
                });
                if (removed > 0) announce(`已删除标签 #${tag}（涉及 ${removed} 条片段）`);
                else if (droppedExtra) announce(`已删除标签 #${tag}`);
                else announce(`标签 #${tag} 已经不在了`);
              },
              onToggleFilter: toggleTagFilter,
              activeTags: Object.fromEntries([...tagFilter].map((tag) => [tag, true])),
            })
          : null,
        notice !== ''
          ? h(
              'div',
              {
                className: noticeIsError ? 'note is-error' : 'note',
                role: noticeIsError ? 'alert' : 'status',
                'aria-live': noticeIsError ? 'assertive' : 'polite',
              },
              h('span', { className: 'note-text' }, notice),
              noticeIsError
                ? h(
                    'button',
                    {
                      type: 'button',
                      className: 'note-x',
                      'aria-label': '关闭提示',
                      onClick: () => setNotice(''),
                    },
                    '✕',
                  )
                : null,
            )
          : null,
      );

      /** Name hits, listed above the pins and marked as conversations rather than pins. */
      const namesSection =
        nameMatches.length > 0
          ? h(
              'div',
              { className: 'namehits' },
              h('div', { className: 'namehits-head' }, `${nameMatches.length} 个会话名命中`),
              nameMatches.map((match) =>
                h(
                  'button',
                  {
                    key: match.id,
                    type: 'button',
                    className: 'namehit',
                    title: '在面板里跳到这个会话的分组（不切换你当前所在的会话）',
                    onClick: () => revealSession(match.id),
                  },
                  h('span', { className: 'namehit-tag' }, '会话名'),
                  h('span', { className: 'namehit-text' }, match.title),
                ),
              ),
            )
          : null;

      let body;

      if (mode === 'summaries') {
        body = h(SummaryList, {
          onOpen: (id) => openSummaryModal({ kind: 'view', id }),
          onCreate: () => {
            switchMode('all');
            setSelectionActive(true);
          },
          query,
          onClearSearch: () => setQuery(''),
        });
      } else if (mode === 'all') {
        body =
          sessionGroups.length === 0 && nameMatches.length === 0
            ? h(
                'div',
                { className: 'empty' },
                h('b', null, query !== '' ? '没有匹配的固定片段' : '还没有固定任何片段'),
                query !== '' ? '换个关键词，或者清掉搜索。' : '在对话里划选一段文字，点浮出来的「固定」。',
              )
            : h(
                'div',
                { className: 'scroll', onScroll: () => cardState.scrollQuiet() },
                namesSection,
                sessionGroups.map(([id, group], index) => {
                  const groupIds = group.pins.map((pin) => pin.id);
                  const groupPicked = groupIds.filter((pinId) => isSelectedId(pinId)).length;
                  const groupAllPicked = groupIds.length > 0 && groupPicked === groupIds.length;
                  return h(
                    'div',
                    {
                      key: id,
                      className: `group-block${pulseId === id ? ' is-pulse' : ''}${group.collapsed ? ' is-folded' : ''}`,
                      'data-session': id,
                      'data-parity': String(index % 2),
                      'data-current': id === sessionId ? '' : undefined,
                      ref: (node) => {
                        // A braced body on purpose: React treats a callback ref's return
                        // value as a cleanup function, and `delete` returns true — so an
                        // arrow body here would have React "clean up" the ref on every
                        // render and the group would never be findable.
                        if (node) groupRefs.current[id] = node;
                        else delete groupRefs.current[id];
                      },
                    },
                    h(
                      'div',
                      {
                        className: 'group',
                        role: 'button',
                        tabIndex: 0,
                        'aria-expanded': group.collapsed ? 'false' : 'true',
                        title: group.collapsed ? '展开这个会话的片段' : '收起这个会话的片段',
                        onClick: () => fold(id),
                        onKeyDown: (event) => {
                          if (event.key !== 'Enter' && event.key !== ' ') return;
                          event.preventDefault();
                          fold(id);
                        },
                      },
                      h('span', { className: 'group-fold', 'aria-hidden': 'true' }, group.collapsed ? '▸' : '▾'),
                      h('span', { className: 'group-mark', 'aria-hidden': 'true' }),
                      h('span', { className: 'group-name' }, group.title),
                      presenceById.get(id) === 'missing'
                        ? h(
                            'span',
                            { className: 'group-why missing', title: '这条对话不在这台机器上：卡片仍可查看与复制，跳转不可用' },
                            '原会话不在本机',
                          )
                        : null,
                      // A group kept because its name matched says so: the pins below it
                      // are not search hits, they are the conversation's whole wall.
                      group.byName ? h('span', { className: 'group-why' }, '会话名命中') : null,
                      // One-click select-all for this conversation. It is a checkbox, not a
                      // fold button, so its click must not reach the header's fold handler,
                      // and its keyboard activation must not either.
                      h(
                        'button',
                        {
                          type: 'button',
                          className: 'group-pick',
                          role: 'checkbox',
                          'aria-checked': groupAllPicked ? 'true' : groupPicked > 0 ? 'mixed' : 'false',
                          'aria-label': `${groupAllPicked ? '取消全选' : '全选'}这个会话的 ${groupIds.length} 条片段`,
                          title: groupAllPicked
                            ? `取消勾选这个会话的 ${groupIds.length} 条片段`
                            : groupPicked > 0
                              ? `再勾上这个会话其余的 ${groupIds.length - groupPicked} 条片段`
                              : `勾选这个会话的 ${groupIds.length} 条片段（进入选择模式）`,
                          'data-on': groupAllPicked ? '' : undefined,
                          'data-partial': groupPicked > 0 && !groupAllPicked ? '' : undefined,
                          onClick: (event) => {
                            event.stopPropagation();
                            setSelectedIds(groupIds, !groupAllPicked);
                          },
                          onKeyDown: (event) => event.stopPropagation(),
                        },
                        groupAllPicked ? '✓' : groupPicked > 0 ? '–' : '',
                      ),
                      h('span', { className: 'group-count' }, `${group.pins.length} 条`),
                    ),
                    group.collapsed
                      ? null
                      : h(
                          'div',
                          { className: 'group-body' },
                          group.pins.map((pin) =>
                            h(PinCard, {
                              key: pin.id,
                              sessionId: id,
                              pin,
                              current: isCurrent && id === sessionId,
                              selecting,
                              selected: isSelectedId(pin.id),
                              onToggleSelect: (pinId) => toggleSelectedId(pinId),
                              missingSession: presenceById.get(id) === 'missing',
                              // A card in 「全部」 is a full citizen, addressed to its own
                              // conversation: it quotes, and it edits that conversation's tags.
                              // It used to get `taggable: false` plus a no-op tag writer, which
                              // did not make it read-only — the editor still opened on a click —
                              // it only made every edit fail with a message about a tag the
                              // passage never had.
                              taggable: true,
                              cardState,
                              onQuote: (target) => quotePin(target, id),
                              onTagChange: (action, tag) => changeTag(pin, id, action, tag),
                              // Only the group matching the conversation on screen can be
                              // jumped to; the others are here to be read, quoted and tagged.
                              foreign: id !== sessionId,
                              context,
                            }),
                          ),
                      ),
                  );
                }),
              );
      } else if (visible.length === 0) {
        body = h(
          'div',
          { className: 'empty' },
          h('b', null, query !== '' || tagFilter.size > 0 ? '没有匹配的固定片段' : '这一段还没固定过任何内容'),
          query !== '' || tagFilter.size > 0
            ? '换个关键词，或者清掉标签筛选。'
            : h(
                'span',
                null,
                '用鼠标划选一段文字，浮条里点「固定」；或用 ',
                h('kbd', null, 'Alt'),
                ' + ',
                h('kbd', null, 'P'),
                '。',
              ),
        );
      } else {
        body = h(
          'div',
          { className: 'scroll', onScroll: () => cardState.scrollQuiet() },
          // No name hits here on purpose: this view manages this conversation, and a name
          // it cannot open its contents from would be a promise it cannot keep.
          visible.map((pin) =>
            h(PinCard, {
              key: pin.id,
              sessionId,
              pin,
              current: false,
              selecting,
              selected: isSelectedId(pin.id),
              onToggleSelect: (pinId) => toggleSelectedId(pinId),
              taggable: true,
              cardState,
              onQuote: (target) => quotePin(target, sessionId),
              onTagChange: (action, tag) => changeTag(pin, sessionId, action, tag),
              context,
            }),
          ),
        );
      }

      return h('div', { 'data-dsh-pins': '', className: 'dsh-pins-root' }, header, body);
      };
    }

    //#endregion

    //#region settings

    /**
     * Upper bound used only to turn a character count into a "约 X%" figure.
     *
     * It is a **character** budget, not a byte budget: Chrome fills a ~5 MB origin quota
     * with roughly 5.0–5.2M UTF-16 characters (measured by filling one in 2049-char blocks
     * until QuotaExceededError). Browsers differ, so every percentage derived from it is
     * labelled 约 and `navigator.storage.estimate()` is deliberately never mixed in — that
     * API answers in bytes including per-entry overhead, and using both would double every
     * number on the page.
     */
    const STORAGE_CHARS_LIMIT = 5_000_000;

    /** One walk of this origin's storage, split into "this plugin" and "everything". */
    function measureStorage() {
      const blank = {
        ours: 0,
        ourKeys: 0,
        all: 0,
        keys: 0,
        pinCount: 0,
        oursShare: 0,
        allShare: 0,
        unavailable: false,
      };
      try {
        if (globalThis.localStorage === undefined) return { ...blank, unavailable: true };
        let ours = 0;
        let ourKeys = 0;
        let all = 0;
        let keys = 0;
        for (let i = 0; i < localStorage.length; i += 1) {
          const key = localStorage.key(i);
          if (key === null) continue;
          const value = localStorage.getItem(key) ?? '';
          const chars = key.length + value.length;
          all += chars;
          keys += 1;
          // `dsh-pins/v1`, `dsh-pins/mode`, and the per-pin text keys of the planned
          // split-key store all live under the package prefix.
          if (key === STATE_KEY || key.startsWith(`${PKG}/`)) {
            ours += chars;
            ourKeys += 1;
          }
        }
        let pinCount = 0;
        for (const [, entry] of store.sessions()) pinCount += entry?.pins?.length ?? 0;
        return {
          ours,
          ourKeys,
          all,
          keys,
          pinCount,
          oursShare: ours / STORAGE_CHARS_LIMIT,
          allShare: all / STORAGE_CHARS_LIMIT,
          unavailable: false,
        };
      } catch (error) {
        console.error('[dsh-pins] 统计存储占用失败', error);
        return { ...blank, unavailable: true };
      }
    }

    /** A character count in the units a person can compare: 字符, 约 KB, 约 MB. */
    function formatChars(chars) {
      if (chars < 1024) return `${chars} 字符`;
      const kb = (chars * 2) / 1024;
      if (kb < 1024) return `${kb.toFixed(kb < 10 ? 1 : 0)} KB（${chars.toLocaleString()} 字符）`;
      return `${(kb / 1024).toFixed(1)} MB（${chars.toLocaleString()} 字符）`;
    }

    /**
     * 固定片段设置页：只读的"已用存储"面板。
     *
     * Read-only on purpose: the first settings page answers "how much room do I take",
     * and nothing on it can destroy data. Every number is re-derived from `localStorage`
     * on mount, on every store change, and on demand, so there is no cached figure that
     * can quietly drift from reality.
     */
    /** Markdown for "open the full diff in a new tab" — no disk writes, same Blob channel. */
    function buildConflictMarkdown(conflicts) {
      const rows = Array.isArray(conflicts) ? conflicts : [];
      const lines = ['# 固定片段导入冲突', '', `共 ${rows.length} 条：同一条 id 在本机与备份里内容不同。默认保留本机，勾选后覆盖。`, ''];
      // Newlines flat, cut first, escape last. Escaping before the cut leaves a trailing
      // backslash, which swallows the cell's closing pipe and shifts every later column; and a
      // literal backslash has to be doubled before pipes are escaped so `\|` stays visible text.
      const oneLine = (value, limit = 300) =>
        String(value ?? '')
          .replace(/\r?\n/g, ' ')
          .slice(0, limit)
          .replace(/\\/g, '\\\\')
          .replace(/\|/g, '\\|');
      const cell = (value) => oneLine(Array.isArray(value) ? value.map((tag) => `#${tag}`).join(' ') : value);
      for (const conflict of rows) {
        lines.push(`## ${oneLine(conflict.local.id, 120)}`);
        lines.push('');
        lines.push('| 字段 | 本机 | 备份 |');
        lines.push('|---|---|---|');
        for (const row of conflict.diff) lines.push(`| ${row.field} | ${cell(row.local)} | ${cell(row.incoming)} |`);
        lines.push('');
        lines.push('**本机正文**');
        lines.push('');
        lines.push(quoteBlock(conflict.local.text ?? ''));
        lines.push('');
        lines.push('**备份正文**');
        lines.push('');
        lines.push(quoteBlock(conflict.incoming.text ?? ''));
        lines.push('');
      }
      return lines.join('\n');
    }

    /** `dsh-pins-import-report-20261122-1435.json` */
    function importReportFileName(stamp) {
      const pad = (value) => String(value).padStart(2, '0');
      return `dsh-pins-import-report-${stamp.getFullYear()}${pad(stamp.getMonth() + 1)}${pad(stamp.getDate())}-${pad(stamp.getHours())}${pad(stamp.getMinutes())}.json`;
    }

    /** A one-line preview of a passage, for the conflict list. */
    function shortText(value) {
      const text = String(value ?? '').replace(/\s+/g, ' ').trim();
      return text.length > 40 ? `${text.slice(0, 40)}…` : text;
    }

    /**
     * A settings section title whose explanation sits behind an icon.
     *
     * Four paragraphs of prose used to push the controls themselves below the fold. The text
     * is still one hover away (native tooltip) and one click away (expanded in place), and it
     * no longer owns the width of the page on first sight.
     */
    function SettingHead({ title, hint, id }) {
      const [open, setOpen] = React.useState(false);
      return h(
      'div',
      {  className: 'head' , ...(id ? { 'data-dsh-settings': id } : {}) },
        h('h3', null, title),
        h(
          'button',
          {
            type: 'button',
            className: 'info',
            title: hint,
            'aria-label': '说明',
            'aria-expanded': open ? 'true' : 'false',
            onClick: () => setOpen((value) => !value),
          },
          'ⓘ',
        ),
        open ? h('p', { className: 'hint' }, hint) : null,
      );
    }

    function StorageSettingsTab({ context }) {
      const [reading, setReading] = React.useState(() => measureStorage());
      React.useEffect(() => store.subscribe(() => setReading(measureStorage())), []);
      const [mode, setModeState] = React.useState(barMode);
      React.useEffect(() => {
        const onChange = () => setModeState(barMode);
        PINS_EVENTS.addEventListener('bar-mode', onChange);
        return () => PINS_EVENTS.removeEventListener('bar-mode', onChange);
      }, []);
      // Whether this DSH build has the host's own selection toolbar (0.2.2+). That element is
      // rendered whenever a conversation is on screen — which is the case while settings are
      // open — so its absence means an older build. The copy below then says what each mode
      // actually does there, instead of letting the user discover it by clicking.
      const hostHasBar = document.querySelector('[data-text-interaction-surface]') !== null;
      const [hoverOn, setHoverState] = React.useState(pinHoverOn);
      React.useEffect(() => {
        const onChange = () => setHoverState(pinHoverOn);
        PINS_EVENTS.addEventListener('pin-hover-mode', onChange);
        return () => PINS_EVENTS.removeEventListener('pin-hover-mode', onChange);
      }, []);
      // ── 备份与恢复 ────────────────────────────────────────────────
      const [pending, setPending] = React.useState(null);
      const [overwrite, setOverwrite] = React.useState(() => new Set());
      const [importPrefs, setImportPrefs] = React.useState(false);
      const [busy, setBusy] = React.useState(false);
      const [report, setReport] = React.useState(null);
      const [promptDraft, setPromptDraft] = React.useState(() => readPromptTemplate());
      const [apiDraft, setApiDraft] = React.useState(() => ({ ...readApiConfig(), key: readApiKey() }));
      const [quoteLimitDraft, setQuoteLimitDraft] = React.useState(() => readSummaryQuoteLimit());
      const [deleteArmed, setDeleteArmed] = React.useState(false);
      /** null = the model list; a model id = its editor page. */
      const [modelEditId, setModelEditId] = React.useState(null);
      const [, setModelTick] = React.useState(0);
      /** Root lists the five areas; a page shows one. Never persisted: reopening settings
       *  must start at the list, not wherever the last visit ended. */
      const [settingsView, setSettingsView] = React.useState('root');
      React.useEffect(() => {
        const onChange = () => setModelTick((value) => value + 1);
        PINS_EVENTS.addEventListener('models-changed', onChange);
        return () => PINS_EVENTS.removeEventListener('models-changed', onChange);
      }, []);
      const fileRef = React.useRef(null);
      const scopedSession = currentSessionId(context);

      const onPickFile = async (event) => {
        const file = event.target.files?.[0] ?? null;
        // Clearing lets the same file be chosen twice in a row.
        event.target.value = '';
        if (!file) return;
        setReport(null);
        setBusy(true);
        try {
          const text = await file.text();
          const parsed = parseBackup(text);
          if (!parsed.ok) {
            setPending(null);
            setReport({ scope: 'backup', ok: false, message: parsed.message });
            return;
          }
          const local = readJson(STATE_KEY, null);
          const plan = planImport(parsed.backup, { sessions: backupObject(local) ? local.sessions ?? {} : {}, summaries: summaryStore.items(), models: readModelsState().items });
          setPending({ backup: parsed.backup, plan, stats: parsed.stats, fileName: file.name });
          setOverwrite(new Set());
          setImportPrefs(false);
        } catch (error) {
          setReport({ scope: 'backup', ok: false, message: `读取文件失败：${String(error?.message ?? error)}` });
        } finally {
          setBusy(false);
        }
      };

      const toggleConflict = (conflict) => {
        const key = `${conflict.sessionId}\u0000${conflict.local.id}`;
        setOverwrite((current) => {
          const next = new Set(current);
          if (next.has(key)) next.delete(key);
          else next.add(key);
          return next;
        });
      };
      const conflicts = pending?.plan.conflicts ?? [];
      const allChosen = conflicts.length > 0 && conflicts.every((conflict) => overwrite.has(`${conflict.sessionId}\u0000${conflict.local.id}`));
      const toggleAll = () => {
        setOverwrite(allChosen ? new Set() : new Set(conflicts.map((conflict) => `${conflict.sessionId}\u0000${conflict.local.id}`)));
      };

      const runImport = () => {
        if (!pending) return;
        setBusy(true);
        // The plan was computed when the file was picked; the local store may have moved since
        // (a pin was filed meanwhile, or another tab imported the same file). Decide again
        // against what is stored right now — the overwrite choices below still apply by key.
        const local = readJson(STATE_KEY, null);
        const plan = planImport(pending.backup, {
          sessions: backupObject(local) ? local.sessions ?? {} : {},
          summaries: summaryStore.items(),
          models: readModelsState().items,
        });
        const result = applyImport(plan, { overwrite, preferences: importPrefs });
        setBusy(false);
        if (!result.ok) {
          setReport({ scope: 'backup', ok: false, message: result.message });
          return;
        }
        const summary = [
          `新增 ${result.added} 条`,
          `覆盖 ${result.overwritten} 条`,
          `标签并集 ${result.tagsMerged} 条`,
          `跳过重复 ${plan.duplicates} 条`,
          result.summariesAdded > 0 ? `总结 ${result.summariesAdded} 条` : '',
          result.summariesDropped > 0 ? `总结放不下 ${result.summariesDropped} 条` : '',
          plan.modelAdd.length > 0 ? `模型 ${plan.modelAdd.length} 个` : '',
        ]
          .filter(Boolean)
          .join(' · ');
        setReport({ scope: 'backup', ok: true, message: `导入完成：${summary}` });
        const saved = downloadJson(importReportFileName(new Date()), {
          format: 'dsh-pins-import-report',
          version: 1,
          importedAt: new Date().toISOString(),
          source: pending.fileName,
          // The denominator: without it, "added 5" cannot be read against the file's size.
          file: { sessions: pending.stats.sessions, pins: pending.stats.pins },
          summaries: { added: result.summariesAdded, dropped: result.summariesDropped, duplicates: plan.summaryDuplicates, conflicts: plan.summaryConflicts },
          models: { added: plan.modelAdd.length, duplicates: plan.modelDuplicates },
          stats: {
            added: result.added,
            overwritten: result.overwritten,
            tagsMerged: result.tagsMerged,
            duplicates: plan.duplicates,
            conflictsKept: plan.conflicts.length - result.overwritten,
            invalidRecords: pending.stats.invalidRecords + plan.invalid,
            truncatedText: pending.stats.truncatedText,
          },
          preferencesImported: importPrefs,
          conflicts: plan.conflicts.map((conflict) => ({
            sessionId: conflict.sessionId,
            id: conflict.local.id,
            fields: conflict.diff.map((row) => row.field),
            overwritten: overwrite.has(`${conflict.sessionId}\u0000${conflict.local.id}`),
          })),
        });
        if (!saved.ok) setReport({ scope: 'backup', ok: true, message: `导入完成：${summary}（报告文件未能保存）` });
        setPending(null);
        // The import may have added models or replaced the selected one: reload the editor so
        // the Key field cannot keep showing a value that no longer belongs to this model.
        setApiDraft({ ...readApiConfig(), key: readApiKey() });
        setQuoteLimitDraft(readSummaryQuoteLimit());
        setPromptDraft(readPromptTemplate());
        setModelEditId(null);
        setModelTick((value) => value + 1);
      };

      const openFullDiff = () => {
        if (!pending) return;
        try {
          const blob = new Blob([buildConflictMarkdown(pending.plan.conflicts)], { type: 'text/markdown;charset=utf-8' });
          const url = URL.createObjectURL(blob);
          const opened = window.open(url, '_blank', 'noopener,noreferrer');
          if (!opened) {
            URL.revokeObjectURL(url);
            setReport({ scope: 'backup', ok: false, message: '浏览器拦住了新标签页：请允许本站弹窗后再点一次' });
            return;
          }
          window.setTimeout(() => URL.revokeObjectURL(url), 60_000);
        } catch (error) {
          setReport({ scope: 'backup', ok: false, message: `打开对比失败：${String(error?.message ?? error)}` });
        }
      };
      const openModelEditor = (id) => {
        const model = readModelsState().items.find((item) => item.id === id) ?? null;
        if (!model) return;
        setApiDraft({ ...apiConfigFor(id), key: apiKeyFor(id) });
        setDeleteArmed(false);
        setModelEditId(id);
      };
      const openNewModel = () => {
        const created = addModel();
        if (!created) {
          setReport({ scope: 'models', ok: false, message: '新建模型失败：这个浏览器不让写存储' });
          return;
        }
        setModelTick((value) => value + 1);
        setModelEditId(created.id);
        setApiDraft({ ...apiConfigFor(created.id), key: '' });
        setDeleteArmed(false);
        setReport(null);
      };
      const enableModel = (id) => {
        if (!selectModel(id)) {
          setReport({ scope: 'models', ok: false, message: '启用失败：这个浏览器不让写存储' });
          return;
        }
        setModelTick((value) => value + 1);
        setReport({ scope: 'models', ok: true, message: `已启用「${apiConfigFor(id).name}」作为默认模型` });
      };
      const copyModel = (id) => {
        const copy = duplicateModel(id);
        if (!copy) {
          setReport({ scope: 'models', ok: false, message: '复制失败：模型不在了，或者存储写不进去' });
          return;
        }
        setModelTick((value) => value + 1);
        setReport({ scope: 'models', ok: true, message: `已复制为「${copy.name}」——Key 没有复制，需要重新填写` });
      };
      const deleteEditingModel = () => {
        if (modelEditId === null) return;
        if (!deleteArmed) {
          setDeleteArmed(true);
          window.setTimeout(() => setDeleteArmed(false), 3000);
          return;
        }
        setDeleteArmed(false);
        if (!deleteModel(modelEditId)) {
          setReport({ scope: 'models', ok: false, message: '删除失败：模型不在列表里，或者存储写不进去' });
          return;
        }
        setModelEditId(null);
        setModelTick((value) => value + 1);
        setApiDraft({ ...readApiConfig(), key: readApiKey() });
        setReport({ scope: 'models', ok: true, message: '已删除这个模型' });
      };

      // Passages filed before the no-overlap rule can still overlap each other. Counted so the
      // user can tidy them up; nothing here ever edits them.
      const overlapCount = React.useMemo(() => {
        const all = [];
        for (const [, entry] of store.sessions()) for (const pin of entry.pins ?? []) all.push(pin);
        return countOverlappingPins(all);
      }, [reading]);
      const [shortcut, setShortcutState] = React.useState(shortcutOn);
      React.useEffect(() => {
        const onChange = () => setShortcutState(shortcutOn);
        PINS_EVENTS.addEventListener('shortcut', onChange);
        return () => PINS_EVENTS.removeEventListener('shortcut', onChange);
      }, []);
      const refresh = React.useCallback(() => setReading(measureStorage()), []);
      const percent = (share) => `约 ${(share * 100).toFixed(share < 0.1 ? 1 : 0)}%`;
      const barState = reading.allShare >= 1 ? 'is-full' : reading.allShare >= 0.9 ? 'is-warn' : '';

      return h(
        'div',
        { className: 'dsh-pins-settings', 'data-dsh-pins': '' },
        h(
          'div',
          { className: 'settings-nav' },
          settingsView === 'root'
            ? h(
                'div',
                { className: 'settings-root' },
                h('div', { className: 'settings-root-title' }, '设置'),
              h(
                'button',
                {
                  key: 'general',
                  type: 'button',
                  className: 'settings-entry',
                  onClick: () => setSettingsView('general'),
                },
                h('b', null, '通用设置'),
                h('span', { className: 'settings-entry-desc' }, '浮条模式、快捷键、悬停浮条'),
              ),
              h(
                'button',
                {
                  key: 'models',
                  type: 'button',
                  className: 'settings-entry',
                  onClick: () => {
                    setModelEditId(null);
                    setSettingsView('models');
                  },
                },
                h('b', null, '模型管理'),
                h('span', { className: 'settings-entry-desc' }, '模型列表、启用、地址、格式、请求模型、Key'),
              ),
              h(
                'button',
                {
                  key: 'prompt',
                  type: 'button',
                  className: 'settings-entry',
                  onClick: () => setSettingsView('prompt'),
                },
                h('b', null, '总结提示词'),
                h('span', { className: 'settings-entry-desc' }, '可编辑的总结模板，随时可载入默认'),
              ),
              h(
                'button',
                {
                  key: 'backup',
                  type: 'button',
                  className: 'settings-entry',
                  onClick: () => setSettingsView('backup'),
                },
                h('b', null, '备份与恢复'),
                h('span', { className: 'settings-entry-desc' }, '导出 JSON、导入、冲突处理'),
              ),
              h(
                'button',
                {
                  key: 'storage',
                  type: 'button',
                  className: 'settings-entry',
                  onClick: () => setSettingsView('storage'),
                },
                h('b', null, '已用存储'),
                h('span', { className: 'settings-entry-desc' }, '本插件与本站的存储占用'),
              ),
              )
            : h(
                'button',
                { type: 'button', className: 'mini', onClick: () => setSettingsView('root') },
                '← 返回',
              ),
        ),
        report && report.scope === settingsView
          ? h('div', { className: report.ok ? 'hint' : 'warn', role: 'status' }, report.message)
          : null,

        h(
          'div',
          { className: 'settings-page', hidden: settingsView !== 'general' },
h(SettingHead, {
          title: '选区浮条',
          id: 'general',
          hint: hostHasBar
            ? '官方的「引用文本」从 DSH 0.2.2 起提供。选「只用官方」后本插件的浮条不再出现（固定仍可用 Alt+P 和右侧面板）；选「只用我的」会隐藏官方那个按钮，但它的引用渲染照常工作。'
            : '当前 DSH 没有官方的「引用文本」浮条（0.2.2 之前）。此时选「只用官方」等于关掉本插件的浮条——固定仍可用 Alt+P 和右侧面板；选「只用我的」与默认效果相同。',
        }),
        h(
          'div',
          { className: 'modes' },
          BAR_MODES.map((id) =>
            h(
              'button',
              {
                key: id,
                type: 'button',
                className: 'mode',
                'data-on': mode === id ? '' : undefined,
                'aria-pressed': mode === id ? 'true' : 'false',
                title: BAR_MODE_HINTS[id],
                onClick: () => setModeState(setBarMode(id)),
              },
              BAR_MODE_LABELS[id],
            ),
          ),
        ),
        h(SettingHead, {
          title: '快捷键',
          hint: 'Alt + P 固定或取消固定当前选区。它挂在页面级监听上；若与别的扩展或插件冲突，可以在这里关掉，关掉不影响浮条按钮与右侧面板。',
        }),
        h(
          'div',
          { className: 'row' },
          h('span', { className: 'k' }, 'Alt + P 固定 / 取消固定'),
          h(
            'button',
            {
              type: 'button',
              className: 'toggle',
              'data-on': shortcut ? '' : undefined,
              'aria-pressed': shortcut ? 'true' : 'false',
              onClick: () => setShortcutState(setShortcut(!shortcut)),
            },
            shortcut ? '已开启' : '已关闭',
          ),
        ),
        h(SettingHead, {
          title: '悬停浮条',
          hint: '鼠标停在已固定段落上时，指针旁会弹出「取消固定 / 引用 / 标签 / 复制」，并给这一段加深高亮与首尾边界线。关掉后这些悬停效果都不再出现；点一下标记跳到卡片仍然可用。',
        }),
        h(
          'div',
          { className: 'row' },
          h('span', { className: 'k' }, '指针悬停显示浮条'),
          h(
            'button',
            {
              type: 'button',
              className: 'toggle',
              'data-on': hoverOn ? '' : undefined,
              'aria-pressed': hoverOn ? 'true' : 'false',
              onClick: () => setHoverState(setPinHover(!hoverOn)),
            },
            hoverOn ? '已开启' : '已关闭',
          ),
        ),
        ),
        h(
          'div',
          { className: 'settings-page', hidden: settingsView !== 'models' },
          (() => {
            const state = readModelsState();
            const editing = modelEditId !== null ? state.items.find((model) => model.id === modelEditId) ?? null : null;
            if (editing) {
              const selected = state.selectedId === editing.id;
              const ready = modelReady(editing.id);
              return h(
                'div',
                { className: 'model-page' },
                h(
                  'div',
                  { className: 'model-editor-top' },
                  h(
                    'button',
                    { type: 'button', className: 'mini', onClick: () => { setModelEditId(null); setDeleteArmed(false); } },
                    '← 返回模型列表',
                  ),
                ),
                h(SettingHead, {
                  title: `总结 API · ${editing.name || '未命名模型'}`,
                  id: 'models',
                  hint: '每个模型单独保存地址、请求模型、Key 与参数；「引用上限」是全局设置，不随模型变化。Key 默认只存在这个标签页，勾选「记住」才会写入本机浏览器（明文，仅建议在自己的电脑上使用）。',
                }),
                h(
                  'div',
                  { className: 'model-status' },
                  h('span', { className: ready ? 'model-badge' : 'model-badge is-warn' }, ready ? '已配置' : '未配置：地址 / 请求模型 / Key 要齐全'),
                  selected
                    ? h('span', { className: 'model-badge is-on' }, '已启用')
                    : h('button', { type: 'button', className: 'mini is-accent', onClick: () => enableModel(editing.id) }, '启用这个模型'),
                ),
                h(
                  'div',
                  { className: 'row' },
                  h('span', { className: 'k' }, '模型备注'),
                  h('input', {
                    className: 'api-input',
                    value: apiDraft.name ?? '',
                    placeholder: '这条模型的备注名（列表里看到的就是它）',
                    onChange: (event) => setApiDraft({ ...apiDraft, name: event.target.value }),
                  }),
                ),
                h(
                  'div',
                  { className: 'row' },
                  h('span', { className: 'k' }, '地址'),
                  h('input', { className: 'api-input', value: apiDraft.endpoint, placeholder: 'https://api.example.com/v1/chat/completions', onChange: (event) => setApiDraft({ ...apiDraft, endpoint: event.target.value }) }),
                ),
                h(
                  'div',
                  { className: 'row' },
                  h('span', { className: 'k' }, '格式'),
                  h(
                    'select',
                    { className: 'api-input', value: apiDraft.format, onChange: (event) => setApiDraft({ ...apiDraft, format: event.target.value }) },
                    h('option', { value: 'openai' }, 'OpenAI 兼容（/chat/completions）'),
                    h('option', { value: 'anthropic' }, 'Anthropic 兼容（/v1/messages）'),
                  ),
                ),
                h(
                  'div',
                  { className: 'row' },
                  h('span', { className: 'k' }, '请求模型'),
                  h('input', { className: 'api-input', value: apiDraft.model, placeholder: '例如 deepseek-chat', onChange: (event) => setApiDraft({ ...apiDraft, model: event.target.value }) }),
                ),
                h(
                  'div',
                  { className: 'row' },
                  h('span', { className: 'k' }, 'Key'),
                  h('input', { className: 'api-input', type: 'password', value: apiDraft.key, placeholder: 'sk-…', onChange: (event) => setApiDraft({ ...apiDraft, key: event.target.value }) }),
                  h('span', { className: 'hint' }, String(apiDraft.key ?? '').trim() === '' ? '未填写（导入的备份不含 key，需要重填）' : '已填写'),
                ),
                h(
                  'div',
                  { className: 'row' },
                  h('span', { className: 'k' }, '输出上限'),
                  h('input', {
                    className: 'api-input',
                    type: 'number',
                    min: 256,
                    max: 131072,
                    step: 256,
                    value: apiDraft.maxTokens,
                    onChange: (event) => setApiDraft({ ...apiDraft, maxTokens: Number(event.target.value) || 0 }),
                  }),
                  h('span', { className: 'hint' }, '思考型模型要留够额度，否则正文会是空的'),
                ),
                h(
                  'div',
                  { className: 'row' },
                  h('span', { className: 'k' }, '思考强度'),
                  h('input', {
                    className: 'api-input',
                    value: apiDraft.effort ?? '',
                    placeholder: '留空 = 不发送；例如 high，或 {"thinking":{"type":"enabled","budget_tokens":2000}}',
                    onChange: (event) => setApiDraft({ ...apiDraft, effort: event.target.value }),
                  }),
                ),
                h(
                  'div',
                  { className: 'row' },
                  h('span', { className: 'k' }, '引用上限'),
                  h('input', {
                    className: 'api-input',
                    type: 'number',
                    min: 200,
                    max: 131072,
                    step: 500,
                    value: quoteLimitDraft,
                    onChange: (event) => setQuoteLimitDraft(Number(event.target.value) || 0),
                  }),
                  h('span', { className: 'hint' }, '全局设置：把总结引用进输入框时最多嵌入多少字；超出会在引用里注明「已截断」'),
                ),
                h(
                  'label',
                  { className: 'mini' },
                  h('input', {
                    type: 'checkbox',
                    checked: apiDraft.rememberKey,
                    onChange: (event) => setApiDraft({ ...apiDraft, rememberKey: event.target.checked }),
                  }),
                  ' 记住 key（明文存在本机浏览器）',
                ),
                h(
                  'div',
                  { className: 'row' },
                  h(
                    'button',
                    {
                      type: 'button',
                      className: 'mini',
                      onClick: () => {
                        const configOk = saveApiConfig({ endpoint: apiDraft.endpoint, model: apiDraft.model, temperature: apiDraft.temperature, maxTokens: apiDraft.maxTokens, rememberKey: apiDraft.rememberKey, format: apiDraft.format, effort: apiDraft.effort, name: apiDraft.name }, editing.id);
                        const keyOk = saveApiKey(apiDraft.key, apiDraft.rememberKey, editing.id);
                        setApiDraft({ ...apiConfigFor(editing.id), key: apiKeyFor(editing.id) });
                        saveSummaryQuoteLimit(quoteLimitDraft);
                        setModelTick((value) => value + 1);
                        const ok = configOk && keyOk;
                        setReport({
                          scope: 'models',
                          ok,
                          message: !configOk
                            ? '模型设置没保存：存储写不进去'
                            : !keyOk
                              ? '模型设置已保存，但 key 没写进去：存储可能已满'
                              : modelReady(editing.id)
                                ? 'API 设置已保存'
                                : '已保存，但还没配全（地址 / 请求模型 / key 都要有）',
                        });
                      },
                    },
                    '保存 API 设置',
                  ),
                  h('span', { className: 'hint' }, ready ? '已配置：生成时直接调用' : '未配置：生成时会把提示词复制出来'),
                ),
                h(
                  'div',
                  { className: 'model-danger' },
                  h('button', { type: 'button', className: 'mini is-danger', onClick: deleteEditingModel }, deleteArmed ? '再点一次删除' : '删除这个模型'),
                  h('span', { className: 'hint' }, '删除会连同它的 Key 一起移除；如果它是默认模型，生成会改用剩下的第一个'),
                ),
              );
            }
            return h(
              'div',
              { className: 'model-page' },
              h(SettingHead, {
                title: '总结 API',
                id: 'models',
                hint: '填了地址、模型和 key 就直接调用（OpenAI 兼容的 /chat/completions，或 Anthropic 兼容的 /v1/messages）；没填则「生成总结」改为复制提示词。Key 默认只存在这个标签页，勾选「记住」才会写入本机浏览器（明文，仅建议在自己的电脑上使用）。',
              }),
              h(
                'div',
                { className: 'model-toolbar' },
                h('span', { className: 'hint' }, state.items.length === 0 ? '还没有模型。新建一个，填上地址、请求模型和 Key。' : '点一张卡片打开它的设置；「启用」决定生成总结时默认用哪个模型。'),
                h('button', { type: 'button', className: 'mini is-accent', onClick: openNewModel }, '＋ 新建模型'),
              ),
              state.items.length === 0
                ? h('div', { className: 'model-empty' }, h('b', null, '还没有模型'), '点「新建模型」开始；不配置也能用「复制提示词」模式。')
                : h(
                    'div',
                    { className: 'model-list' },
                    state.items.map((model) => {
                      const selected = model.id === state.selectedId;
                      const configured = modelReady(model.id);
                      return h(
                        'div',
                        {
                          key: model.id,
                          className: `model-card${selected ? ' is-active' : ''}`,
                          role: 'button',
                          tabIndex: 0,
                          'aria-label': `编辑模型 ${model.name}`,
                          onClick: () => openModelEditor(model.id),
                          onKeyDown: (event) => {
                            if (event.key !== 'Enter' && event.key !== ' ') return;
                            event.preventDefault();
                            openModelEditor(model.id);
                          },
                        },
                        h('span', { className: 'model-dot', 'data-ready': configured ? '' : undefined, 'aria-hidden': 'true' }),
                        h(
                          'div',
                          { className: 'model-main' },
                          h(
                            'div',
                            { className: 'model-title-row' },
                            h('b', { className: 'model-name' }, model.name || '未命名模型'),
                            selected ? h('span', { className: 'model-badge is-on' }, '已启用') : null,
                            configured ? null : h('span', { className: 'model-badge is-warn' }, '未配置'),
                            model.format === 'anthropic' ? h('span', { className: 'model-badge' }, 'Anthropic') : null,
                          ),
                          h('span', { className: 'model-url' }, model.endpoint || '（未填写地址）'),
                          h('span', { className: 'model-meta' }, `${model.model || '（未填写请求模型）'} · ${apiKeyFor(model.id) ? 'Key 已填写' : 'Key 未填写'}`),
                        ),
                        h(
                          'div',
                          { className: 'model-actions' },
                          selected
                            ? null
                            : h(
                                'button',
                                {
                                  type: 'button',
                                  className: 'mini is-accent',
                                  title: '生成总结时默认使用这个模型',
                                  onClick: (event) => {
                                    event.stopPropagation();
                                    enableModel(model.id);
                                  },
                                },
                                '启用',
                              ),
                          h(
                            'button',
                            {
                              type: 'button',
                              className: 'mini',
                              title: '编辑这个模型',
                              onClick: (event) => {
                                event.stopPropagation();
                                openModelEditor(model.id);
                              },
                            },
                            '编辑',
                          ),
                          h(
                            'button',
                            {
                              type: 'button',
                              className: 'mini',
                              title: '复制成一个新模型（不复制 Key）',
                              onClick: (event) => {
                                event.stopPropagation();
                                copyModel(model.id);
                              },
                            },
                            '复制',
                          ),
                        ),
                      );
                    }),
                  ),
            );
          })(),
        ),
        h(
          'div',
          { className: 'settings-page', hidden: settingsView !== 'prompt' },
h(SettingHead, {
          title: '总结提示词',
          id: 'prompt',
          hint: '「复制提示词」模式用的模板。默认值随插件发布、永远可用；改坏了点「载入默认提示词」即可恢复。{{sources}} 决定片段插在哪里——删掉它时片段会追加在末尾，不会丢。默认模板要求 AI 第一行写纯文本标题；保存时会把它拆成标题，并从正文里移除。',
        }),
        h('textarea', {
          className: 'prompt-editor',
          value: promptDraft,
          rows: 8,
          spellCheck: false,
          onChange: (event) => setPromptDraft(event.target.value),
        }),
        h(
          'div',
          { className: 'row' },
          h(
            'button',
            {
              type: 'button',
              className: 'mini',
              onClick: () => {
                const ok = savePromptTemplate(promptDraft);
                setReport({ scope: 'prompt', ok, message: ok ? '提示词已保存' : '保存失败：存储写不进去' });
              },
            },
            '保存',
          ),
          h(
            'button',
            {
              type: 'button',
              className: 'mini',
              onClick: () => {
                setPromptDraft(DEFAULT_SUMMARY_PROMPT);
                savePromptTemplate('');
                setReport({ scope: 'prompt', ok: true, message: '已载入默认提示词（下次打开也用它）' });
              },
            },
            '载入默认提示词',
          ),
        ),
        ),
        h(
          'div',
          { className: 'settings-page', hidden: settingsView !== 'backup' },
h(SettingHead, {
          title: '备份与恢复',
          id: 'backup',
          hint: 'JSON 备份用于换机器或清缓存后恢复（给机器看）；面板顶部的「导出」是 markdown 提纲（给人看）。导入只合并、不删除：重复的跳过，同一条 id 内容不同时默认保留本机。',
        }),
        h(
          'div',
          { className: 'row' },
          h('span', { className: 'k' }, '导出'),
          h(
            'button',
            {
              type: 'button',
              className: 'mini',
              onClick: () => {
                void exportBackupJson().then((outcome) => setReport({ scope: 'backup', ok: outcome.ok, message: outcome.message }));
              },
            },
            '全部',
          ),
          h(
            'button',
            {
              type: 'button',
              className: 'mini',
              title: scopedSession
                ? `只导出「${readSessionTitle(context, scopedSession) || '主栏当前对话'}」的片段与相关总结——右侧面板开着或关着都算`
                : '主栏没有正在查看的对话，也没有打开的面板',
              // Not disabled: a greyed button explains nothing. Clicking it says why it cannot
              // act, which is the same rule the rest of this plugin follows.
              onClick: () => {
                if (!scopedSession) {
                  setReport({ scope: 'backup', ok: false, message: '右侧栏没有打开的对话：先打开它再导出本会话，或改用「导出全部」' });
                  return;
                }
                void exportBackupJson(scopedSession).then((outcome) => setReport({ scope: 'backup', ok: outcome.ok, message: outcome.message }));
              },
            },
            '本会话',
          ),
        ),
        h(
          'div',
          { className: 'row' },
          h('span', { className: 'k' }, '导入'),
          h(
            'button',
            { type: 'button', className: 'mini', onClick: () => fileRef.current?.click(), disabled: busy },
            busy ? '读取中…' : '选择备份文件',
          ),
          h('input', {
            ref: fileRef,
            type: 'file',
            accept: 'application/json,.json',
            style: { display: 'none' },
            onChange: onPickFile,
          }),
        ),
        pending
          ? h(
              'div',
              { className: 'preview' },
              h('div', { className: 'row' }, h('span', { className: 'k' }, '文件'), h('span', { className: 'v' }, pending.fileName)),
              h(
                'div',
                { className: 'row' },
                h('span', { className: 'k' }, '内容'),
                h(
                  'span',
                  { className: 'v' },
                  `${pending.stats.sessions} 个对话 · ${pending.stats.pins} 条片段`,
                ),
              ),
              h(
                'div',
                { className: 'row' },
                h('span', { className: 'k' }, '结果'),
                h(
                  'span',
                  { className: 'v' },
                  [
                    `新增 ${pending.plan.add.length}`,
                    `重复 ${pending.plan.duplicates}`,
                    `冲突 ${pending.plan.conflicts.length}`,
                    pending.plan.summaryAdd.length > 0 ? `总结 ${pending.plan.summaryAdd.length}` : '',
                    pending.plan.modelAdd.length > 0 ? `模型 ${pending.plan.modelAdd.length}` : '',
                    pending.stats.invalidRecords + pending.plan.invalid > 0
                      ? `无效 ${pending.stats.invalidRecords + pending.plan.invalid}`
                      : '',
                    pending.stats.truncatedText > 0 ? `超长截断 ${pending.stats.truncatedText}` : '',
                  ]
                    .filter(Boolean)
                    .join(' · '),
                ),
              ),
              conflicts.length > 0
                ? h(
                    'div',
                    { className: 'conflicts' },
                    h(
                      'div',
                      { className: 'row' },
                      h('span', { className: 'k' }, '冲突'),
                      h('button', { type: 'button', className: 'mini', onClick: openFullDiff }, '在新标签页查看完整对比'),
                    ),
                    h('p', { className: 'hint' }, '同一条 id 在本机与备份里内容不同。默认保留本机；勾选后覆盖。'),
                    h(
                      'label',
                      { className: 'mini' },
                      h('input', { type: 'checkbox', checked: allChosen, onChange: toggleAll }),
                      ' 全选',
                    ),
                    conflicts.slice(0, 200).map((conflict) =>
                      h(
                        'label',
                        { key: `${conflict.sessionId}:${conflict.local.id}`, className: 'conflict' },
                        h('input', {
                          type: 'checkbox',
                          checked: overwrite.has(`${conflict.sessionId}\u0000${conflict.local.id}`),
                          onChange: () => toggleConflict(conflict),
                        }),
                        h('span', { className: 'diff' }, conflict.diff.map((row) => row.field).join(' · ')),
                        h(
                          'span',
                          { className: 'snippet' },
                          `本机：${shortText(conflict.local.text)} ⟷ 备份：${shortText(conflict.incoming.text)}`,
                        ),
                      ),
                    ),
                    conflicts.length > 200
                      ? h('p', { className: 'hint' }, `其余 ${conflicts.length - 200} 条按「保留本机」处理。`)
                      : null,
                  )
                : null,
              h(
                'label',
                { className: 'mini' },
                h('input', { type: 'checkbox', checked: importPrefs, onChange: (event) => setImportPrefs(event.target.checked) }),
                ' 同时导入偏好（会用备份里的设置覆盖当前界面设置，含浮条模式 / 快捷键 / 悬停浮条 / 面板高度）',
              ),
              h(
                'div',
                { className: 'row' },
                h(
                  'button',
                  {
                    type: 'button',
                    className: 'mini',
                    onClick: () => {
                      setPending(null);
                      setReport(null);
                    },
                  },
                  '取消',
                ),
                h(
                  'button',
                  { type: 'button', className: 'mini', onClick: runImport, disabled: busy },
                  `导入（片段 ${pending.plan.add.length} · 总结 ${pending.plan.summaryAdd.length} · 模型 ${pending.plan.modelAdd.length}）`,
                ),
              ),
            )
          : null,
        ),
        h(
          'div',
          { className: 'settings-page', hidden: settingsView !== 'storage' },
h(SettingHead, {
          title: '已用存储',
          id: 'storage',
          hint: `片段存在这个站点的浏览器存储里，不上传、不同步；清除「Cookie 及其他网站数据」会一并清掉，换端口或域名访问也看不到同一份。百分比按字符数 ÷ 约 ${(STORAGE_CHARS_LIMIT / 10000).toFixed(0)} 万估算（不同浏览器的上限不同，所以标「约」）。${
            reading.ourKeys > 0 ? `本插件目前占用 ${reading.ourKeys} 个存储键。` : ''
          }`,
        }),
        reading.unavailable
          ? h(
              'div',
              { className: 'warn' },
              '这个页面不允许访问本地存储：占用无法统计，片段也不会被保存。',
            )
          : null,
        h(
          'div',
          { className: 'row' },
          h('span', { className: 'k' }, '本插件'),
          h(
            'span',
            { className: 'v' },
            `${reading.pinCount} 条片段 · ${formatChars(reading.ours)} · ${percent(reading.oursShare)}`,
          ),
        ),
        h(
          'div',
          { className: 'row' },
          h('span', { className: 'k' }, '本站总计'),
          h(
            'span',
            { className: 'v' },
            `${reading.keys} 个键 · ${formatChars(reading.all)} · ${percent(reading.allShare)}`,
          ),
        ),
        h(
          'div',
          { className: `dsh-pins-meter ${barState}`.trim(), role: 'img', 'aria-label': `本站存储已用 ${percent(reading.allShare)}` },
          h('i', { style: { width: `${Math.min(100, reading.allShare * 100).toFixed(1)}%` } }),
        ),
        reading.allShare >= 0.9
          ? h(
              'div',
              { className: 'warn', role: 'status' },
              reading.allShare >= 1
                ? '本站存储已满：新的固定不会保存。删掉一些片段，或清理这个站点的数据后重试。'
                : '本站存储已用约 90% 以上：再存内容可能失败，建议先清理。',
            )
          : null,
        overlapCount > 0
          ? h(
              'div',
              { className: 'warn', role: 'status' },
              `有 ${overlapCount} 条旧片段互相重叠。新固定不会再产生重叠；这些旧记录不会被自动改动，可以在「全部」视图里手动整理。`,
            )
          : null,
        h('div', { className: 'row' }, h('button', { type: 'button', className: 'mini', onClick: refresh }, '重新统计')),
        ),
      );
    }

    //#endregion

    //#region registration

    /**
     * Whether the Sidebar's tab type registered, so the panel can say so when it did not.
     *
     * Reaching the registry can fail (its provider is installed after this package loads),
     * and until now that failure lived only in the console: the tab simply never existed
     * and nothing explained why. The three states are surfaced in the panel instead.
     */
    const tabTypeStatus = { state: 'pending', detail: '' };

    /**
     * Whether the `@` menu source registered, so the panel can say so when it did not.
     *
     * This one is worse than the tab type when it fails quietly: the tab type failing still
     * leaves a visible side effect (no panel), while this leaves the plugin looking complete
     * and merely missing a row inside **another plugin's** menu — where nobody would think to
     * look. States: `pending` (still waiting for the pipeline), `ready`, `failed`.
     */
    const chipSourceStatus = { state: 'pending', detail: '' };

    /**
     * The left sidebar's entry to this panel.
     *
     * This lives in `sidebar.footer.action` — the slot declared for "actions beside
     * Settings" — and deliberately *not* in `sidebar.panellist`. That slot is for global
     * panels: its host renders one button per entry and its click calls
     * `selectPanel(id)`, so an entry whose id is not a registered *main panel* is a
     * button that does nothing. This action opens the right column's tab instead, which
     * keeps the conversation in the main column exactly where it was.
     */
    function PinnedPanelEntry({ context, wide }) {
      const [count, setCount] = React.useState(() => totalPins());
      const [problem, setProblem] = React.useState('');
      const [flash, setFlash] = React.useState(false);

      React.useEffect(() => store.subscribe(() => setCount(totalPins())), []);

      const open = () => {
        setFlash(true);
        window.setTimeout(() => setFlash(false), 500);
        let service = null;
        try {
          service = context?.get?.('sidebarRight') ?? null;
        } catch (error) {
          console.error('[dsh-pins] 取 sidebarRight 失败', error);
        }
        if (!service || typeof service.openTab !== 'function') {
          setProblem('右侧栏服务不可用');
          console.error('[dsh-pins] 左栏入口：sidebarRight 服务不可用');
          return;
        }
        if (tabTypeStatus.state !== 'ready') {
          setProblem(`标签类型未注册（${tabTypeStatus.state}）`);
        }
        try {
          service.openTab(TAB_KIND);
          setProblem('');
        } catch (error) {
          const message = String(error?.message ?? error);
          console.error('[dsh-pins] 左栏入口打开面板失败', error);
          setProblem(message);
        }
      };

      const label = count > 0 ? `固定片段（${count} 条）` : '固定片段';
      return h(
        'button',
        {
          type: 'button',
          className: `dsh-pins-entry${flash ? ' is-flash' : ''}`,
          title: problem === '' ? label : `${label}：${problem}`,
          'aria-label': '固定片段',
          onClick: open,
        },
        h(
          'svg',
          { viewBox: '0 0 24 24', width: 16, height: 16, 'aria-hidden': true, focusable: 'false' },
          h('rect', { x: 4, y: 4, width: 12, height: 12, rx: 2.5, fill: 'none', stroke: 'currentColor', strokeWidth: 1.7 }),
          h('rect', { x: 9, y: 9, width: 11, height: 11, rx: 2.5, fill: 'currentColor', fillOpacity: 0.2, stroke: 'currentColor', strokeWidth: 1.7 }),
        ),
        wide ? h('span', { className: 'dsh-pins-entry-label' }, '固定片段') : null,
        count > 0 ? h('span', { className: 'dsh-pins-entry-count' }, count > 99 ? '99+' : count) : null,
      );
    }

    /** Pins across every Session, for the entry's badge. */
    function totalPins() {
      try {
        return store.sessions().reduce((total, [, entry]) => total + (entry.pins?.length ?? 0), 0);
      } catch {
        return 0;
      }
    }

    /**
     * Contain a render failure to this plugin.
     *
     * A slot entry that throws during render is emptied by the slot runtime, and
     * an error that escapes the entry can take the whole application down with
     * it. Catching here turns either outcome into one small notice that names
     * what failed, while the rest of the page keeps working.
     *
     * The healthy path renders `children` with no wrapper element: in the
     * frame-wide overlay layer every direct child is made clickable by the host,
     * so an extra wrapper would become a click and scroll blocker. The fallback
     * notice is a single small fixed box for the same reason.
     */
    class Guard extends React.Component {
      constructor(props) {
        super(props);
        this.state = { message: '' };
      }

      static getDerivedStateFromError(error) {
        return { message: String(error?.message ?? error ?? '未知错误') };
      }

      componentDidCatch(error, info) {
        console.error(`[dsh-pins] ${this.props?.label ?? '组件'}渲染失败`, error, info?.componentStack ?? '');
      }

      render() {
        if (this.state.message !== '') {
          return h('div', { className: 'dsh-pins-crash', role: 'status' }, `${this.props?.label ?? '固定片段'}渲染失败：${this.state.message}`);
        }
        return this.props?.children ?? null;
      }
    }

    function apply(context) {
      const disposers = [];
      const own = (dispose) => {
        if (typeof dispose === 'function') disposers.push(dispose);
      };

      try {
        own(registerStyles());
      } catch (error) {
        console.error('[dsh-pins] 样式注入失败', error);
      }

      // The saved toolbar mode decides one global CSS attribute: on first paint, before any
      // selection exists. Failure here must not take the plugin down — the mode is a
      // preference, and `both` is what the absent attribute means.
      try {
        applyBarMode();
        own(() => {
          delete document.documentElement.dataset.dshPinsBarMode;
        });
      } catch (error) {
        console.error('[dsh-pins] 浮条模式初始化失败', error);
      }

      own(startMarkerWatch());
      own(startPinHover());

      let slots = null;
      try {
        slots = context.get('slots') ?? null;
      } catch (error) {
        console.error('[dsh-pins] 取 slots 服务失败', error);
      }
      if (slots && typeof slots.inject === 'function' && typeof slots.register === 'function') {
        try {
          own(
            slots.inject('shell.overlay', () =>
              slots.register({ name: 'shell.overlay', id: PKG, order: 30, label: 'Pinned passages' }, () =>
                // No wrapper element: the host's overlay layer makes every direct
                // child clickable (`overlayLayer > *`), so anything that spans the
                // frame here would swallow every click and every scroll in the
                // app. The bar and the pill carry their own hit area instead.
                // A Fragment, not an element: the overlay layer makes each direct child a
                // full-frame hit area, so the wrapper must add no node of its own.
                h(
                  React.Fragment,
                  null,
                  h(Guard, { label: '浮条' }, h(FloatingActions, { context })),
                  // The modals render nothing unless open, so they add no always-on layer.
                  h(SummaryModal),
                  h(BatchDialog),
                ),
              ),
            ),
          );
          own(
            slots.inject('sidebar.right.pane.tab', () =>
              slots.register({ name: 'sidebar.right.pane.tab', key: TAB_ID }, (props) =>
                h(Guard, { label: '固定片段' }, h(createPinsPanel(context), props)),
              ),
            ),
          );
          own(
            slots.inject('sidebar.right.pane.tab.title', () =>
              slots.register(
                { name: 'sidebar.right.pane.tab.title', key: TAB_ID },
                // A component, not a string: the count has to follow the store, or the
                // chip keeps showing a number that the panel below has already refuted.
                function PinsTabTitle(props) {
                  const [count, setCount] = React.useState(() =>
                    props?.sessionId ? store.count(props.sessionId) : 0,
                  );
                  React.useEffect(() => {
                    const sync = () => setCount(props?.sessionId ? store.count(props.sessionId) : 0);
                    sync();
                    return store.subscribe(sync);
                  }, [props?.sessionId]);
                  return count > 0 ? `固定片段 · ${count}` : '固定片段';
                },
              ),
            ),
          );
          // The map lives where the host keeps its own Session views: 「对话」「轨迹」and us. The
          // slot is session-scoped, so the host hands the id to `inject`; the map uses it only to
          // ring the conversation the user is currently reading.
          own(
            slots.inject('conversation.view', () =>
              slots.register(
                {
                  name: 'conversation.view',
                  id: 'pins-map',
                  order: 20,
                  label: '片段地图',
                  inject: (sessionId) => ({ sessionId }),
                },
                (props) => h(Guard, { label: '片段地图' }, h(PinsMapView, { ...props, context })),
              ),
            ),
          );
        } catch (error) {
          console.error('[dsh-pins] slot registration failed', error);
        }
      } else {
        console.error('[dsh-pins] the slots service is unavailable; the UI cannot register');
      }

      // A persistent way in: the right column can be closed, and then nothing reaches the
      // pins. The entry sits beside Settings at the sidebar foot — the slot declared for
      // exactly this — and is contributed through `slots.inject` so it waits for the slot
      // to exist rather than assuming load order.
      if (slots && typeof slots.inject === 'function' && typeof slots.register === 'function') {
        try {
          own(
            slots.inject('sidebar.footer.action', () =>
              slots.register({ name: 'sidebar.footer.action', id: PKG, order: 40, label: '固定片段' }, (props) =>
                h(PinnedPanelEntry, { context, wide: props?.wide === true }),
              ),
            ),
          );
        } catch (error) {
          console.error('[dsh-pins] 左栏入口注册失败', error);
        }
      }

      // 设置页的入口。
      //
      // DSH 0.3 把插件管理从「设置 → 插件」挪到了左侧栏的「更多 → 浏览更多插件」。
      // `settings.section` 是 0.3 的设置分区：它会出现在设置导航里，也会被插件页按
      // 注册模块（本包的模块名是 `dsh-pins`）认领，挂到 dsh-pins 的插件行/详情上，
      // 所以用户从「更多 → 浏览更多插件」打开 dsh-pins 后也能进入这个页面。
      if (slots && typeof slots.inject === 'function' && typeof slots.register === 'function') {
        try {
          own(
            slots.inject('settings.section', () =>
              slots.register(
                { name: 'settings.section', id: PKG, order: 40, label: '固定片段' },
                (props) => h(StorageSettingsTab, { context, close: props?.close }),
              ),
            ),
          );
        } catch (error) {
          console.error('[dsh-pins] 设置分区注册失败', error);
        }
      }

      // 插件管理页（0.3 左侧栏「更多 → 浏览更多插件」）里这一行的配置页。插件管理按
      // `<包名>#<row id>` 找 row config；它优先于 settings.section 的自动认领，因此
      // 无论宿主是否把 settings.section 的 module 认成 `dsh-pins`，dsh-pins 这一行都
      // 有「配置」入口，点进去就是同一个设置页。页面里仍然保留 settings.section，
      // 所以正常设置导航中也有一份。
      if (slots && typeof slots.inject === 'function' && typeof slots.register === 'function') {
        try {
          own(
            slots.inject('plugins.row.config', () =>
              slots.register(
                { name: 'plugins.row.config', key: `${PKG}#${PKG}` },
                (props) => {
                  if (props?.view === 'summary') return h('span', null, '固定片段：选区浮条、模型、提示词、备份与恢复');
                  if (props?.view !== 'page') return null;
                  return h(StorageSettingsTab, { context, close: props?.close });
                },
              ),
            ),
          );
        } catch (error) {
          console.error('[dsh-pins] 插件行配置页注册失败', error);
        }
      }

      // 旧宿主（0.2.x）的「设置 → 插件」页签。0.3 已移除这个 slot；保留注册是为了
      // 不让旧版用户丢失设置入口，新宿主上它不会出现，也不会和上面的 settings.section 重复。
      if (slots && typeof slots.inject === 'function' && typeof slots.register === 'function') {
        try {
          own(
            slots.inject('settings.plugins.tab', () =>
              slots.register(
                { name: 'settings.plugins.tab', id: PKG, order: 40, label: '固定片段' },
                () => h(StorageSettingsTab, { context }),
              ),
            ),
          );
        } catch (error) {
          console.error('[dsh-pins] 旧版设置页注册失败', error);
        }
      }

      // The Sidebar's tab registry is provided after this package loads, so the
      // type registration retries on a short timer instead of holding a hard
      // dependency the browser half cannot express.
      let attempts = 0;
      let timer = null;
      const schedule = (callback, delay) => {
        try {
          return context.setTimeout(callback, delay);
        } catch {
          return window.setTimeout(callback, delay);
        }
      };
      const tryRegister = () => {
        let tabs = null;
        try {
          tabs = context.get('sidebarRightTabs') ?? null;
        } catch (error) {
          console.error('[dsh-pins] 取 sidebarRightTabs 失败', error);
          return;
        }
        if (tabs && typeof tabs.register === 'function') {
          // Ask before claiming. A live edit rematerializes this module and runs `apply`
          // again while the previous instance's registration is still in the registry, so
          // registering unconditionally threw `already registered` and the panel announced
          // a failure that a page refresh then "fixed". An existing registration of our own
          // kind is success: the tab is usable either way.
          let held = null;
          try {
            held = typeof tabs.get === 'function' ? (tabs.get(TAB_KIND) ?? null) : null;
          } catch {
            held = null;
          }
          if (held) {
            tabTypeStatus.state = 'ready';
            tabTypeStatus.detail = '';
            return;
          }
          try {
            own(
              tabs.register({
                id: TAB_ID,
                kind: TAB_KIND,
                title: () => '固定片段',
                // Keep the panel mounted when the user switches to the file tree and
                // back: the search term, the tag filter and the scroll position are
                // view state worth more than the memory the body costs.
                keepMounted: true,
              }),
            );
            tabTypeStatus.state = 'ready';
            tabTypeStatus.detail = '';
          } catch (error) {
            const message = String(error?.message ?? error);
            // A collision on our own id means an earlier instance holds it and the kind is
            // therefore registered; that is a working panel, not a failure.
            if (/already registered|already taken|duplicate/i.test(message)) {
              console.warn('[dsh-pins] 标签类型已由先前实例注册，沿用现有注册', message);
              tabTypeStatus.state = 'ready';
              tabTypeStatus.detail = '';
              return;
            }
            console.error('[dsh-pins] tab type registration failed', error);
            tabTypeStatus.state = 'failed';
            tabTypeStatus.detail = message;
          }
          return;
        }
        attempts += 1;
        if (attempts < 40) {
          timer = schedule(tryRegister, 250);
          return;
        }
        console.error('[dsh-pins] sidebarRightTabs never appeared; the panel cannot be opened');
        tabTypeStatus.state = 'failed';
        tabTypeStatus.detail = '右侧栏的标签注册表始终没有出现（sidebarRightTabs）';
      };
      tryRegister();

      /** Reveal the panel for a chip click; `''` means it worked, anything else is the reason. */
      const openPanel = () => {
        let service = null;
        try {
          service = context.get('sidebarRight') ?? null;
        } catch (error) {
          console.error('[dsh-pins] 取 sidebarRight 失败', error);
        }
        if (!service || typeof service.openTab !== 'function') return '右侧栏服务不可用';
        try {
          service.openTab(TAB_KIND);
          return '';
        } catch (error) {
          console.error('[dsh-pins] openTab 失败', error);
          return String(error?.message ?? error);
        }
      };

      // The `@` menu's source registry arrives after this package loads, so this retries
      // like the tab registry does. It differs in one way that matters: the pipeline keys
      // sources by (trigger, name) and throws on a collision, so a live edit that runs
      // `apply` again has to take its own previous registration down first — through a
      // global, because the new module instance has no other way to reach it.
      const TRIGGER_SLOT = '__dshPinsTriggerSource';
      // Patience, in half-second steps. Waiting for a service that arrives after this package
      // costs one idle timer; giving up on it costs the feature for the page's whole life.
      const TRIGGER_TRIES = 120;
      const TRIGGER_FAIL_TRIES = 20;
      let triggerAttempts = 0;
      let triggerTimer = null;

      /** Drop whatever a previous module generation registered. Global first, so a throw cannot strand it. */
      const dropHeldTrigger = () => {
        const held = globalThis[TRIGGER_SLOT];
        if (!held || held.owner !== PKG || typeof held.dispose !== 'function') return false;
        delete globalThis[TRIGGER_SLOT];
        try {
          held.dispose();
        } catch (error) {
          console.warn('[dsh-pins] 旧的 @ 触发源释放失败', error);
        }
        return true;
      };

      const registerTrigger = () => {
        let service = null;
        try {
          service = context.get('inputTriggers') ?? null;
        } catch (error) {
          // A throw here is treated as "not here yet", not as a verdict. It used to `return`,
          // so a single throw during startup left the @ menu without this feature for the
          // rest of the page's life, with nothing but one console.error to show for it.
          console.warn('[dsh-pins] 取 inputTriggers 抛错，稍后重试', error);
          service = null;
        }
        if (!service || typeof service.registerSource !== 'function') {
          triggerAttempts += 1;
          if (triggerAttempts < TRIGGER_TRIES) {
            triggerTimer = schedule(registerTrigger, 500);
            return;
          }
          console.warn('[dsh-pins] 输入触发器服务始终没有出现：输入框的 @ 菜单里不会有「固定片段」');
          chipSourceStatus.state = 'failed';
          chipSourceStatus.detail = '输入触发器服务（inputTriggers）始终没有出现';
          PINS_EVENTS.dispatchEvent(new Event('status'));
          return;
        }
        try {
          const source = createPinsTriggerSource({
            titleOf: (sessionId) => readSessionTitle(context, sessionId),
            openPanel,
          });
          let dispose;
          try {
            dispose = service.registerSource(source);
          } catch (error) {
            const message = String(error?.message ?? error);
            if (!/already registered|already taken|duplicate|unique/i.test(message)) throw error;
            // The name is still held — by a previous module generation, or by an instance
            // whose teardown has not run yet. Take that one down and register ours again.
            //
            // The old order was drop-then-register, and it had a hole: when the registration
            // half failed, the drop half had already destroyed the working source, so the
            // menu lost the entry entirely — while the code reported "already registered,
            // keeping the existing one" as if something were still serving it.
            console.warn('[dsh-pins] @ 触发源名字被占用，释放旧的再注册一次', message);
            dropHeldTrigger();
            dispose = service.registerSource(source);
          }
          const record = { owner: PKG, dispose };
          globalThis[TRIGGER_SLOT] = record;
          // One line, once, at startup: without it "the source did not register" and "the
          // menu did not offer it" look identical from the outside, and they need very
          // different fixes.
          console.log('[dsh-pins] 已注册 @ 固定片段触发源');
          chipSourceStatus.state = 'ready';
          chipSourceStatus.detail = '';
          PINS_EVENTS.dispatchEvent(new Event('status'));
          own(() => {
            if (globalThis[TRIGGER_SLOT] === record) delete globalThis[TRIGGER_SLOT];
            try {
              dispose();
            } catch (error) {
              console.warn('[dsh-pins] @ 触发源释放失败', error);
            }
          });
        } catch (error) {
          console.error('[dsh-pins] @ 触发源注册失败，稍后重试', error);
          triggerAttempts += 1;
          if (triggerAttempts < TRIGGER_FAIL_TRIES) {
            triggerTimer = schedule(registerTrigger, 500);
            return;
          }
          chipSourceStatus.state = 'failed';
          chipSourceStatus.detail = String(error?.message ?? error);
          PINS_EVENTS.dispatchEvent(new Event('status'));
        }
      };
      registerTrigger();

      return () => {
        // Nothing below can finish a request that is still streaming, so stop them here: the
        // response reader would otherwise keep running and then write a summary into a store this
        // generation no longer owns.
        for (const task of summaryTaskState.items) {
          if (task.status !== 'running') continue;
          try {
            task.controller?.abort();
          } catch {
            /* already settled */
          }
        }
        summaryTaskState.items = [];
        summaryTaskListeners.clear();
        closeSummaryModal();
        setSelectionActive(false);
        try {
          if (timer !== null) context.clearTimeout(timer);
        } catch {
          /* the timer may already be gone */
        }
        try {
          if (triggerTimer !== null) context.clearTimeout(triggerTimer);
        } catch {
          /* the retry may never have been scheduled */
        }
        while (disposers.length > 0) {
          const dispose = disposers.pop();
          try {
            dispose();
          } catch (error) {
            console.error('[dsh-pins] disposer failed', error);
          }
        }
      };
    }

    return {
      inject: ['slots'],
      apply,
    };
  },
});
