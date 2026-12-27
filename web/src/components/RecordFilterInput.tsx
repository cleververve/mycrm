import { useState, type JSX } from 'react';

import type { GridFilterInputValueProps } from '@cleververve/datagrid';

import { api } from '../api';
import { useAsync } from '../hooks';
import { t } from '../lib/i18n';
import { LookupInput } from './LookupInput';

type InputComponent = (props: GridFilterInputValueProps) => JSX.Element;

const components = new Map<string, InputComponent>();

/**
 * Выбор записи объекта `object` для условия фильтра. У каждого объекта свой
 * компонент: по нему таблица понимает, что при смене колонки выбранная запись
 * другого объекта не подходит, и стирает её.
 */
export function recordFilterInput(object: string): InputComponent {
  let component = components.get(object);
  if (!component) {
    component = (props) => <RecordFilterInput {...props} object={object} />;
    components.set(object, component);
  }
  return component;
}

function RecordFilterInput({ item, applyValue, object }: GridFilterInputValueProps & { object: string }) {
  const value = typeof item.value === 'string' ? item.value : '';
  const [picked, setPicked] = useState<{ id: string; name: string } | null>(null);
  const known = picked?.id === value;
  // Запись пришла из адреса страницы, её название ещё не известно.
  const names = useAsync((signal) => api.names(value === '' || known ? [] : [value], signal), [value, known]);
  return (
    <LookupInput
      id={`filter-record-${item.id}`}
      object={object}
      value={value}
      displayName={known ? picked.name : names.data?.[value]?.name}
      invalid={false}
      fieldLabel={t('Value')}
      onChange={(id, name) => {
        setPicked({ id, name });
        applyValue({ ...item, value: id === '' ? undefined : id });
      }}
    />
  );
}
