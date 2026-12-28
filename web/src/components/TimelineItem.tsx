import { useEffect, useId, useRef, useState } from 'react';
import { Link } from 'react-router-dom';

import type { ActivityKind, NameMap, ObjectDescribe, TimelineRow } from '../api';
import { useObjects } from '../App';
import { ignoreKeyRepeat } from '../lib/assignments';
import { ownCurrency } from '../lib/currencies';
import { t } from '../lib/i18n';
import { isOverdue, otherRecords, rowDate, rowFields, rowPhrase, type TimelineSection } from '../lib/timeline';
import { ActivityIcon } from './ActivityIcon';
import { FieldValue } from './FieldValue';

interface Props {
  row: TimelineRow;
  kind: ActivityKind;
  describe: ObjectDescribe;
  section: TimelineSection;
  names: NameMap;
  /** Запись, на карточке которой стоит лента. */
  pageRecord: string;
  expanded: boolean;
  busy: boolean;
  /** Идёт именно выполнение: флажок уже отмечен. */
  completing: boolean;
  /** Открыта другая форма: новая правка стёрла бы введённое в неё. */
  editingOther: boolean;
  onExpand: (open: boolean) => void;
  onComplete: () => void;
  onEdit: () => void;
  onDelete: () => void;
}

/** Активность в ленте: кто и когда, другие её записи, по раскрытию — заполненные поля. */
export function TimelineItem({ row, kind, describe, section, names, pageRecord, expanded, busy, completing, editingOther, onExpand, onComplete, onEdit, onDelete }: Props) {
  const { me } = useObjects();
  const [confirming, setConfirming] = useState(false);
  const detailsId = useId();
  const root = useRef<HTMLLIElement>(null);
  const { record } = row;
  const overdue = section === 'upcoming' && isOverdue(row, kind, describe);
  const ownerId = typeof record.owner_id === 'string' ? record.owner_id : null;
  const ownerName = ownerId === null ? undefined : ownerId === me?.id ? me.name : names[ownerId]?.name;
  const owner = ownerName === undefined ? null : { name: ownerName, me: ownerId === me?.id };
  // Запись, которой пользователь не видит, названия не имеет и не упоминается.
  const others = otherRecords(row, describe, pageRecord).flatMap((id) => {
    const target = names[id];
    return target ? [{ id, ...target }] : [];
  });
  const access = record._access;

  return (
    <li className="timeline-row" ref={root} data-activity={record.id} data-kind={kind.key}>
      <button
        type="button"
        className="timeline-toggle"
        aria-expanded={expanded}
        aria-controls={expanded ? detailsId : undefined}
        aria-label={t('Details of {name}', { name: record.name })}
        onClick={() => onExpand(!expanded)}
      >
        <span aria-hidden="true">{expanded ? '▾' : '▸'}</span>
      </button>
      <ActivityIcon icon={kind.icon} />
      <div className="timeline-body">
        <div className="timeline-head">
          {section === 'upcoming' && kind.completion !== null && access?.edit === true && (
            <input type="checkbox" aria-label={t('Complete {name}', { name: record.name })} checked={completing} disabled={busy} onChange={onComplete} />
          )}
          <Link className="timeline-name" to={`/o/${row.object}/${record.id}`}>
            {record.name}
          </Link>
          <span className={overdue ? 'timeline-date overdue' : 'timeline-date'}>{rowDate(row, kind, section, describe)}</span>
          {(access?.edit || access?.delete) && (
            <RowMenu
              name={record.name}
              disabled={busy}
              items={[
                ...(access.edit ? [{ label: t('Edit'), onSelect: onEdit, disabled: editingOther }] : []),
                ...(access.delete ? [{ label: t('Delete'), onSelect: () => setConfirming(true) }] : []),
              ]}
            />
          )}
        </div>
        <p className="hint">
          {rowPhrase(kind, section, overdue, owner)}
          {others.map((o, i) => (
            <span key={o.id}>
              {i === 0 ? ' · ' : ', '}
              <Link to={`/o/${o.object}/${o.id}`}>{o.name}</Link>
            </span>
          ))}
        </p>
        {confirming && (
          <div className="form-actions timeline-confirm">
            <span className="hint">{t('Move to the recycle bin?')}</span>
            <button type="button" className="danger" autoFocus disabled={busy} onClick={onDelete} onKeyDown={ignoreKeyRepeat}>
              {t('Delete')}
            </button>
            <button type="button" disabled={busy}
              onClick={() => {
                setConfirming(false);
                root.current?.querySelector<HTMLElement>('[aria-haspopup="menu"]')?.focus();
              }}
            >
              {t('Cancel')}
            </button>
          </div>
        )}
        {expanded && (
          <dl className="fields columns timeline-details" id={detailsId}>
            {rowFields(row, describe).map((field) => (
              <div className={`field${field.type === 'textarea' ? ' wide' : ''}`} key={field.name}>
                <dt>{field.label}</dt>
                <dd>
                  <FieldValue field={field} value={record[field.name]} names={names} currency={ownCurrency(describe.name, record, me?.company_currency)} />
                </dd>
              </div>
            ))}
          </dl>
        )}
      </div>
    </li>
  );
}

/** Меню строки: стрелки ходят по пунктам, Escape закрывает и возвращает фокус на кнопку. */
function RowMenu({ name, items, disabled }: { name: string; items: { label: string; onSelect: () => void; disabled?: boolean }[]; disabled: boolean }) {
  const [open, setOpen] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  const button = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    if (!open) return;
    root.current?.querySelector<HTMLElement>('[role="menuitem"]:enabled')?.focus();
    const outside = (event: PointerEvent) => {
      if (!(event.target instanceof Node && root.current?.contains(event.target))) setOpen(false);
    };
    document.addEventListener('pointerdown', outside, true);
    return () => document.removeEventListener('pointerdown', outside, true);
  }, [open]);

  return (
    <div
      className="timeline-menu"
      ref={root}
      onKeyDown={(event) => {
        if (!open) return;
        if (event.key === 'Tab') setOpen(false);
        if (event.key === 'Escape') {
          event.stopPropagation();
          setOpen(false);
          button.current?.focus();
        }
        if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
          event.preventDefault();
          const all = [...(root.current?.querySelectorAll<HTMLElement>('[role="menuitem"]:enabled') ?? [])];
          const at = all.indexOf(document.activeElement as HTMLElement);
          all[(at + (event.key === 'ArrowDown' ? 1 : -1) + all.length) % all.length]?.focus();
        }
      }}
    >
      <button
        ref={button}
        type="button"
        className="button"
        aria-haspopup="menu"
        aria-expanded={open}
        aria-label={t('Actions for {name}', { name })}
        disabled={disabled}
        onClick={() => setOpen(!open)}
      >
        <span aria-hidden="true">▾</span>
      </button>
      {open && (
        <div className="timeline-menu-items" role="menu" aria-label={t('Actions for {name}', { name })}>
          {items.map((item) => (
            <button
              type="button"
              role="menuitem"
              key={item.label}
              disabled={item.disabled}
              title={item.disabled ? t('Save or cancel the open form first') : undefined}
              onClick={() => {
                setOpen(false);
                item.onSelect();
              }}
            >
              {item.label}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}
