// CodeMirror 6 的打包入口：npm run vendor 以 esbuild 打包到 ui/vendor/cm/（ES module＋分割，程式碼區塊的語言延遲載入）
export { EditorState, EditorSelection, Compartment, Prec } from '@codemirror/state';
export {
  EditorView, keymap, lineNumbers, highlightActiveLine, highlightActiveLineGutter, drawSelection, dropCursor,
  rectangularSelection, crosshairCursor, highlightSpecialChars,
} from '@codemirror/view';
export { defaultKeymap, history, historyKeymap, indentWithTab, undo, redo } from '@codemirror/commands';
export { search, searchKeymap, highlightSelectionMatches, openSearchPanel, closeSearchPanel, SearchQuery, setSearchQuery } from '@codemirror/search';
export { syntaxHighlighting, bracketMatching, indentOnInput, foldGutter, foldKeymap, indentUnit } from '@codemirror/language';
export { markdown, markdownLanguage } from '@codemirror/lang-markdown';
export { languages } from '@codemirror/language-data';
export { classHighlighter } from '@lezer/highlight';
