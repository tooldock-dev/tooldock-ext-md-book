/**
 * CodeMirror 6 編輯器（設計文件〈編輯〉）：
 * - 第一次切到編輯／分割模式才載入 ui/vendor/cm/codemirror.js（純閱讀不載入）
 * - Markdown 語法上色（程式碼區塊的語言用到才載入）、搜尋取代面板、多游標、復原歷史
 * - 工具列沿用 EditorCore 的純函式，以 transaction 套用，⌘Z 可以逐步復原
 * - 只繪製可見的行，大文件也能順暢編輯
 * 依賴：window.EditorCore
 */
(function () {
  'use strict';

  let cmLoad = null;
  const loadCm = () => {
    if (!cmLoad) {
      cmLoad = import('./vendor/cm/codemirror.js').catch((err) => {
        cmLoad = null;
        throw new Error(`無法載入編輯器（CodeMirror）：${err.message}`);
      });
    }
    return cmLoad;
  };

  /** 搜尋面板與其他介面文字 */
  const PHRASES = {
    Find: '尋找', Replace: '取代', next: '下一個', previous: '上一個', all: '全部',
    'match case': '大小寫', regexp: '規則運算式', 'by word': '整個字', replace: '取代', 'replace all': '全部取代',
    close: '關閉', 'current match': '目前', 'replaced $ matches': '已取代 $ 處', 'replaced match on line $': '已取代第 $ 行',
    'on line': '在第', 'Go to line': '前往行', go: '前往', 'Folded lines': '已摺疊', 'Unfolded lines': '已展開',
    'Fold line': '摺疊', 'Unfold line': '展開', 'Selection deleted': '已刪除選取',
  };

  const EC = () => window.EditorCore;

  /** 工具列動作 → EditorCore 的編輯 */
  const ACTIONS = {
    bold: (t, s, e) => EC().toggleInline(t, s, e, '**', '粗體'),
    italic: (t, s, e) => EC().toggleInline(t, s, e, '*', '斜體'),
    strike: (t, s, e) => EC().toggleInline(t, s, e, '~~', '刪除線'),
    code: (t, s, e) => EC().toggleInline(t, s, e, '`', 'code'),
    h1: (t, s, e) => EC().setHeading(t, s, e, 1),
    h2: (t, s, e) => EC().setHeading(t, s, e, 2),
    h3: (t, s, e) => EC().setHeading(t, s, e, 3),
    ul: (t, s, e) => EC().toggleList(t, s, e, 'ul'),
    ol: (t, s, e) => EC().toggleList(t, s, e, 'ol'),
    task: (t, s, e) => EC().toggleList(t, s, e, 'task'),
    quote: (t, s, e) => EC().toggleQuote(t, s, e),
    codeBlock: (t, s, e) => EC().codeBlock(t, s, e),
    table: (t, s, e) => EC().table(t, s, e, 3, 2),
    link: (t, s, e) => EC().link(t, s, e),
    hr: (t, s, e) => EC().horizontalRule(t, s, e),
  };

  class Editor {
    /**
     * @param {HTMLElement} host
     * @param {string} text
     * @param {{ onChange?: Function, onScroll?: Function, onSelection?: Function, keys?: object[], fontSize?: number, lineNumbers?: boolean, wrap?: boolean }} opts
     */
    static async create(host, text, opts = {}) {
      const cm = await loadCm();
      return new Editor(cm, host, text, opts);
    }

    constructor(cm, host, text, opts) {
      this.cm = cm;
      this.opts = opts;
      this.gutter = new cm.Compartment();
      this.wrap = new cm.Compartment();
      const toolbarKeys = [
        { key: 'Mod-b', run: () => this.action('bold') },
        { key: 'Mod-i', run: () => this.action('italic') },
        { key: 'Mod-k', run: () => this.action('link') },
        { key: 'Mod-Shift-x', run: () => this.action('strike') },
        { key: 'Mod-e', run: () => false },
        ...(opts.keys || []),
      ];
      const extensions = [
        this.gutter.of(opts.lineNumbers === false ? [] : [cm.lineNumbers(), cm.highlightActiveLineGutter()]),
        cm.highlightSpecialChars(),
        cm.history(),
        cm.drawSelection(),
        cm.dropCursor(),
        cm.EditorState.allowMultipleSelections.of(true),
        cm.indentOnInput(),
        cm.syntaxHighlighting(cm.classHighlighter),
        cm.bracketMatching(),
        cm.rectangularSelection(),
        cm.crosshairCursor(),
        cm.highlightActiveLine(),
        cm.highlightSelectionMatches(),
        cm.search({ top: true }),
        cm.indentUnit.of('  '),
        cm.Prec.high(cm.keymap.of(toolbarKeys)),
        cm.keymap.of([...cm.searchKeymap, ...cm.historyKeymap, ...cm.defaultKeymap, cm.indentWithTab]),
        cm.markdown({ base: cm.markdownLanguage, codeLanguages: cm.languages }),
        this.wrap.of(opts.wrap === false ? [] : cm.EditorView.lineWrapping),
        cm.EditorState.phrases.of(PHRASES),
        cm.EditorView.contentAttributes.of({ spellcheck: 'false', autocorrect: 'off', autocapitalize: 'off' }),
        cm.EditorView.updateListener.of((u) => {
          if (u.docChanged && opts.onChange) opts.onChange(u);
          if (u.selectionSet && opts.onSelection) opts.onSelection(u);
        }),
      ];
      this.view = new cm.EditorView({ state: cm.EditorState.create({ doc: text, extensions }), parent: host });
      if (opts.fontSize) this.view.dom.style.fontSize = `${opts.fontSize}px`;
      if (opts.onScroll) this.view.scrollDOM.addEventListener('scroll', () => opts.onScroll(), { passive: true });
      this.savedDoc = this.view.state.doc;
    }

    get state() { return this.view.state; }
    getText() { return this.view.state.doc.toString(); }
    get length() { return this.view.state.doc.length; }

    /** 和上次儲存的內容不同（Text.eq 依區塊比較，不必轉成字串） */
    isDirty() { return !this.view.state.doc.eq(this.savedDoc); }
    markSaved() { this.savedDoc = this.view.state.doc; }

    /** 外部修改後重新載入：整份替換（可以用 ⌘Z 復原） */
    replaceAll(text) {
      const cur = this.view.state.doc;
      if (cur.toString() === text) return;
      const head = Math.min(this.view.state.selection.main.head, text.length);
      this.view.dispatch({ changes: { from: 0, to: cur.length, insert: text }, selection: { anchor: head } });
    }

    focus() { this.view.focus(); }

    /** 工具列：以 EditorCore 計算編輯後套用 */
    action(name) {
      const fn = ACTIONS[name];
      if (!fn) return false;
      const st = this.view.state;
      const sel = st.selection.main;
      const ed = fn(st.doc.toString(), sel.from, sel.to);
      if (!ed) return true;
      this.view.dispatch({
        changes: { from: ed.from, to: ed.to, insert: ed.insert },
        selection: { anchor: ed.selStart, head: ed.selEnd },
        scrollIntoView: true,
        userEvent: 'input.format',
      });
      this.view.focus();
      return true;
    }

    /** 工具列按鈕的亮起狀態 */
    activeState() {
      const st = this.view.state;
      const sel = st.selection.main;
      const line = st.doc.lineAt(sel.from);
      const endLine = st.doc.lineAt(sel.to);
      if (endLine.number - line.number > 200) return {};
      const from = line.from;
      const text = st.doc.sliceString(from, endLine.to);
      return EC().active(text, sel.from - from, sel.to - from);
    }

    /** 開啟搜尋面板，帶入要找的文字 */
    openSearch(query, { replace = false } = {}) {
      const cm = this.cm;
      cm.openSearchPanel(this.view);
      if (query != null) {
        this.view.dispatch({ effects: cm.setSearchQuery.of(new cm.SearchQuery({ search: query, replace: '' })) });
      }
      const panel = this.view.dom.querySelector('.cm-search');
      const input = panel && panel.querySelector(replace ? 'input[name=replace]' : 'input[name=search]');
      if (input) { input.focus(); input.select(); }
    }

    /** 捲到第 line 行（1 起算），放在畫面上方 */
    scrollToLine(line, { select = false } = {}) {
      const doc = this.view.state.doc;
      const l = doc.line(Math.max(1, Math.min(doc.lines, line)));
      this.view.dispatch({
        selection: select ? { anchor: l.from } : undefined,
        effects: this.cm.EditorView.scrollIntoView(l.from, { y: 'start', yMargin: 8 }),
      });
    }

    /** 畫面最上方那一行（1 起算）與行內比例 */
    topLine() {
      const v = this.view;
      const top = v.scrollDOM.scrollTop;
      const block = v.lineBlockAtHeight(top);
      const line = v.state.doc.lineAt(block.from).number;
      const frac = block.height ? (top - block.top) / block.height : 0;
      return { line, frac: Math.max(0, Math.min(1, frac)) };
    }

    /** 捲到第 line 行的 frac 位置（分割模式同步捲動用） */
    scrollToFraction(line, frac) {
      const v = this.view;
      const doc = v.state.doc;
      const l = doc.line(Math.max(1, Math.min(doc.lines, line)));
      const block = v.lineBlockAt(l.from);
      v.scrollDOM.scrollTop = block.top + frac * block.height;
    }

    cursorInfo() {
      const st = this.view.state;
      const sel = st.selection.main;
      const line = st.doc.lineAt(sel.head);
      return { line: line.number, col: sel.head - line.from + 1, selected: sel.to - sel.from, cursors: st.selection.ranges.length };
    }

    setOptions({ lineNumbers, wrap, fontSize }) {
      const cm = this.cm;
      const effects = [];
      if (lineNumbers !== undefined) effects.push(this.gutter.reconfigure(lineNumbers ? [cm.lineNumbers(), cm.highlightActiveLineGutter()] : []));
      if (wrap !== undefined) effects.push(this.wrap.reconfigure(wrap ? cm.EditorView.lineWrapping : []));
      if (effects.length) this.view.dispatch({ effects });
      if (fontSize) this.view.dom.style.fontSize = `${fontSize}px`;
    }

    destroy() { this.view.destroy(); }
  }

  window.MdEditor = { Editor, loadCm, ACTIONS };
}());
