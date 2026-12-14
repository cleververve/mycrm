import { Link } from 'react-router-dom';

import type { FieldMeta, NameMap } from '../api';
import { formatValue, isReference } from '../lib/fields';

/** Значение поля для чтения; ссылка на другую запись показывается её названием. */
export function FieldValue({ field, value, names }: { field: FieldMeta; value: unknown; names: NameMap }) {
  if (isReference(field)) {
    if (typeof value !== 'string' || value === '') return null;
    const target = names[value];
    // Названия нет, если запись лежит в корзине или пользователю не видна.
    return target ? <Link to={`/o/${target.object}/${value}`}>{target.name}</Link> : <span className="hint">{value}</span>;
  }
  const text = formatValue(field, value);
  return field.type === 'textarea' ? <span className="multiline">{text}</span> : <>{text}</>;
}
