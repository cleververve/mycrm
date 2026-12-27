import { useEffect, useRef, useState, type ReactNode } from 'react';

import { t } from '../lib/i18n';

interface Props {
  /** Id поля, у которого есть свой `<label>`. */
  id?: string;
  /** Подпись поля, когда своего `<label>` нет: таких списков на странице несколько. */
  label?: string;
  /** Что написано на кнопке. */
  action?: string;
  disabled?: boolean;
  invalid?: boolean;
  /** Почему форму не отправить, пока выбранное не добавлено; без него — отправится без выбранного. */
  pending?: string;
  onAdd: (value: string) => void;
  /** Варианты; первый — пустой, с подсказкой. */
  children: ReactNode;
}

/**
 * Список «выбрать и добавить». Добавляет кнопка, а не выбор: закрытый список стрелка меняет сразу, и с клавиатуры
 * добавлялось бы первое же, что в нём есть.
 */
export function AddSelect({ id, label, action = t('Add'), disabled, invalid, pending, onAdd, children }: Props) {
  const [value, setValue] = useState('');
  const select = useRef<HTMLSelectElement>(null);
  useEffect(() => select.current?.setCustomValidity(value === '' ? '' : (pending ?? '')), [value, pending]);
  return (
    <span className="add-select">
      <select ref={select} id={id} aria-label={label} aria-invalid={invalid} disabled={disabled} value={value} onChange={(e) => setValue(e.target.value)}>
        {children}
      </select>
      <button
        type="button"
        aria-label={label && `${action}: ${label}`}
        disabled={disabled || value === ''}
        onClick={() => {
          // Выбранного могло уже не стать: тогда в списке снова первый, пустой.
          const chosen = select.current?.value;
          setValue('');
          // Кнопка сейчас выключится, и фокус с неё пропал бы.
          select.current?.focus();
          if (chosen) onAdd(chosen);
        }}
      >
        {action}
      </button>
    </span>
  );
}
