import { createContext, useContext, useEffect, useRef, type ComponentProps } from 'react';

import type { FilterModel } from '../lib/filters';
import { t } from '../lib/i18n';
import { ConditionsEditor } from './ConditionsEditor';

/** Недописанные условия блока: номер первой такой строки и все строки редактора. */
export interface UnfinishedConditions {
  row: number;
  model: FilterModel;
}

/** Страница с формой: она помнит недописанное по `id` редактора, пока его не допишут или не уберут сам блок. */
export const UnfinishedVisibility = createContext<{
  drafts: Record<string, UnfinishedConditions | null>;
  report: (id: string, draft: UnfinishedConditions | null) => void;
}>({ drafts: {}, report: () => {} });

type EditorProps = ComponentProps<typeof ConditionsEditor>;
type Props = Omit<EditorProps, 'onChange' | 'unfinishedHint' | 'draft'> & {
  open: boolean;
  onChange: (filter: Parameters<EditorProps['onChange']>[0]) => void;
};

/**
 * Условия видимости блока страницы. Недописанное условие страницу сохранить не даёт, и закрытый редактор его помнит.
 * Стоит на странице, пока есть сам блок, — открыт редактор или нет.
 */
export function VisibilityConditions({ open, onChange, ...props }: Props) {
  const { drafts, report } = useContext(UnfinishedVisibility);
  const { id } = props;
  const draft = drafts[id] ?? null;
  // Блок перенесли — его редактор встал на новом месте, а прежний, уходя, недописанное убрал.
  const moved = useRef(draft);
  useEffect(() => {
    if (moved.current) report(id, moved.current);
    return () => report(id, null);
  }, [report, id]);
  const hint = t('A condition with a field needs a value.');
  if (!open) return draft && <p className="hint warning">{hint}</p>;
  return (
    <ConditionsEditor
      {...props}
      draft={draft?.model}
      unfinishedHint={hint}
      onChange={(next, row, model) => {
        report(id, row === null ? null : { row, model });
        onChange(next);
      }}
    />
  );
}
