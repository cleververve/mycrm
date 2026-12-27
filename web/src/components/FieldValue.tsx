import { Link } from 'react-router-dom';

import type { FieldMeta, NameMap, RecordTotal } from '../api';
import { formatValue, isReference, totalProblem } from '../lib/fields';

interface Props {
  field: FieldMeta;
  value: unknown;
  names: NameMap;
  /** Валюта сводной суммы и причина, по которой её нет. */
  total?: RecordTotal | undefined;
  /** Валюта записи: по ней — знаки денежного поля. */
  currency?: unknown;
}

/** Значение поля для чтения; ссылка на другую запись показывается её названием. */
export function FieldValue({ field, value, names, total, currency }: Props) {
  if (isReference(field)) {
    if (typeof value !== 'string' || value === '') return null;
    const target = names[value];
    // Названия нет, если запись лежит в корзине или пользователю не видна.
    return target ? <Link to={`/o/${target.object}/${value}`}>{target.name}</Link> : <span className="hint">{value}</span>;
  }
  const text = formatValue(field, value, undefined, total?.currency ?? currency);
  if (total) {
    const problem = totalProblem(total);
    if (problem !== null) return <span className="hint">{problem}</span>;
    return <>{text === '' ? '' : `${text} ${total.currency}`}</>;
  }
  return field.type === 'textarea' ? <span className="multiline">{text}</span> : <>{text}</>;
}
