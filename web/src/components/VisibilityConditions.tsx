import { createContext, useContext, useEffect, type ComponentProps } from 'react';

import { t } from '../lib/i18n';
import { ConditionsEditor } from './ConditionsEditor';

/** Страница с формой: ей редактор видимости `id` говорит о номере недописанной строки, `null` — такой нет. */
export const UnfinishedVisibility = createContext<(id: string, row: number | null) => void>(() => {});

type Props = Omit<ComponentProps<typeof ConditionsEditor>, 'onChange' | 'unfinishedHint'> & {
  onChange: (filter: Parameters<ComponentProps<typeof ConditionsEditor>['onChange']>[0]) => void;
};

/** Условия видимости блока страницы. Недописанное условие страницу сохранить не даёт. */
export function VisibilityConditions({ onChange, ...props }: Props) {
  const report = useContext(UnfinishedVisibility);
  const { id } = props;
  // Закрыли редактор — недописанной строки больше нет.
  useEffect(() => () => report(id, null), [report, id]);
  return (
    <ConditionsEditor
      {...props}
      unfinishedHint={t('A condition with a field needs a value.')}
      onChange={(next, row) => {
        report(id, row);
        onChange(next);
      }}
    />
  );
}
