import { useContext, type MouseEvent } from 'react';
import { Link } from 'react-router-dom';

import type { FieldMeta, NameMap, RecordTotal } from '../api';
import { formatValue, isReference, totalProblem } from '../lib/fields';
import { dialAddress } from '../lib/phone';
import { CallLinkContext, useDial } from '../phone/context';
import { Money } from './Money';

interface Props {
  field: FieldMeta;
  value: unknown;
  names: NameMap;
  /** Валюта сводной суммы и причина, по которой её нет. */
  total?: RecordTotal | undefined;
  /** Валюта записи: по ней — знаки денежного поля, и код её стоит после числа. */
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
    return <Money text={text} currency={total.currency} />;
  }
  // Текст, в котором номера нет, остаётся текстом.
  const dial = field.text_format === 'phone' ? dialAddress(text) : null;
  if (dial !== null) return <PhoneNumber address={dial} text={text} />;
  if (field.money) return <Money text={text} currency={currency} />;
  return field.type === 'textarea' ? <span className="multiline">{text}</span> : <>{text}</>;
}

/** Номер набирает панель Phone, а без неё и по щелчку с Ctrl, Shift или средней кнопкой — телефон или софтфон компьютера. */
function PhoneNumber({ address, text }: { address: string; text: string }) {
  const dial = useDial();
  const link = useContext(CallLinkContext);
  const onClick = (event: MouseEvent) => {
    if (!dial || event.ctrlKey || event.metaKey || event.shiftKey) return;
    event.preventDefault();
    dial(address.slice('tel:'.length), link);
  };
  return <a href={address} onClick={onClick}>{text}</a>;
}
