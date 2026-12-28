import { useEffect, useRef } from 'react';

import { indentWithTab } from '@codemirror/commands';
import type { CompletionContext, CompletionResult } from '@codemirror/autocomplete';
import { javascript } from '@codemirror/lang-javascript';
import { HighlightStyle, syntaxHighlighting } from '@codemirror/language';
import { setDiagnostics } from '@codemirror/lint';
import { EditorView, keymap } from '@codemirror/view';
import { tags } from '@lezer/highlight';
import { basicSetup } from 'codemirror';

import { t } from '../lib/i18n';
import { suggest, type Vocabulary } from '../lib/triggers';

// Цвета — переменные из styles.css: у светлой и тёмной темы они свои.
const highlight = HighlightStyle.define([
  { tag: [tags.keyword, tags.bool, tags.null], color: 'var(--code-keyword)' },
  { tag: [tags.string, tags.special(tags.string), tags.regexp], color: 'var(--code-string)' },
  { tag: tags.number, color: 'var(--code-number)' },
  { tag: tags.comment, color: 'var(--text-muted)', fontStyle: 'italic' },
  { tag: [tags.typeName, tags.className], color: 'var(--code-type)' },
]);

interface Props {
  /** Исходный текст; дальше редактор ведёт его сам и сообщает о правках. */
  initial: string;
  vocabulary: Vocabulary;
  /** Ошибка, которую надо показать в коде; строка — с единицы. */
  error: { line: number; message: string } | null;
  onChange: (text: string) => void;
  /** Ctrl+S или ⌘S. */
  onSave: () => void;
}

/** Редактор кода триггера. */
export function CodeEditor({ initial, vocabulary, error, onChange, onSave }: Props) {
  const host = useRef<HTMLDivElement>(null);
  const view = useRef<EditorView | null>(null);
  // Редактор создаётся один раз, а обработчики и словарь берёт всегда последние.
  const latest = useRef({ vocabulary, onChange, onSave });
  latest.current = { vocabulary, onChange, onSave };

  useEffect(() => {
    const language = javascript({ typescript: true });
    const complete = (context: CompletionContext): CompletionResult | null => {
      const line = context.state.doc.lineAt(context.pos);
      const before = line.text.slice(0, context.pos - line.from);
      const found = suggest(before, latest.current.vocabulary, context.state.doc.sliceString(0, line.from));
      return found && { from: context.pos - found.typed.length, options: found.options, validFor: /^\w*$/ };
    };
    const editor = new EditorView({
      parent: host.current!,
      doc: initial,
      extensions: [
        keymap.of([
          {
            key: 'Mod-s',
            preventDefault: true,
            run: () => {
              latest.current.onSave();
              return true;
            },
          },
          indentWithTab,
        ]),
        basicSetup,
        language,
        language.language.data.of({ autocomplete: complete }),
        syntaxHighlighting(highlight),
        EditorView.contentAttributes.of({ 'aria-label': t('Code', {}, 'source') }),
        EditorView.updateListener.of((update) => {
          if (update.docChanged) latest.current.onChange(update.state.doc.toString());
        }),
      ],
    });
    view.current = editor;
    return () => {
      view.current = null;
      editor.destroy();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- редактор заводится один раз: другой триггер — другой экземпляр компонента
  }, []);

  useEffect(() => {
    const editor = view.current;
    if (!editor) return;
    const { doc } = editor.state;
    const line = error && doc.line(Math.min(Math.max(error.line, 1), doc.lines));
    editor.dispatch(
      setDiagnostics(
        editor.state,
        error && line ? [{ from: line.from, to: line.to, severity: 'error', message: error.message }] : [],
      ),
      line ? { effects: EditorView.scrollIntoView(line.from, { y: 'nearest' }) } : {},
    );
  }, [error]);

  return <div className="code-editor" ref={host} />;
}
