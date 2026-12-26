// Ячейки списка с правкой прямо в них (MC-11, docs/inline-edit.md): редактор, ячейка с правкой
// или ошибкой и отметка строки. Правки и ошибки приходят контекстом из списка, а не через колонки:
// колонки грида не пересобираются на каждую правку.

import { createContext, useCallback, useContext, useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import type { KeyboardEvent, MutableRefObject, ReactNode } from 'react';

import { GridCellEditStopReasons, GridPopup, type GridApi, type GridRenderEditCellParams } from '@cleververve/datagrid';

import type { FieldMeta, NameMap, RecordData } from '../api';
import { fromFormValue, toFormValue, validateValues, type FormValue, type FormValues } from '../lib/fields';
import { t } from '../lib/i18n';
import {
  applySummaryText,
  cellError,
  markerMessages,
  pickedName,
  sameFieldValue,
  type ApplySummary,
  type CellCommit,
  type EditContext,
  type Edits,
  type SaveErrors,
} from '../lib/inlineEdit';
import { UNCHOSEN } from '../lib/lookup';
import { FieldControl } from './FieldInput';

/** Открытый редактор ячейки: что нужно списку, когда грид завершит правку. */
export interface OpenEditor {
  id: string;
  field: string;
  /** Флажок «Apply to N selected records». */
  apply: boolean;
  /** Запись, выбранная в поиске ссылки: её название показать в ячейке. */
  picked: { id: string; name: string; object: string } | null;
  /** Набранное в поиске ссылки, но не выбранное. */
  typed: string;
}

export interface InlineEditValue {
  ctx: EditContext;
  names: NameMap;
  edits: Edits;
  errors: SaveErrors;
  /** Показанные колонки: ошибки скрытых — у отметки строки. */
  visible: ReadonlySet<string>;
  labelOf: (name: string) => string;
  /** Значения формы записи с правками. */
  rowValues: (id: string) => FormValues;
  /** Сколько выбранных записей предложить в «Apply to N selected records»; `null` — флажка нет. */
  applyOffer: (id: string) => number | null;
  /** Итог «Apply to N» для значения — той же функцией, что и само применение. */
  previewApply: (commit: CellCommit) => ApplySummary | null;
  editor: MutableRefObject<OpenEditor | null>;
}

export const InlineEditContext = createContext<InlineEditValue | null>(null);

function useInlineEdit(): InlineEditValue {
  const value = useContext(InlineEditContext);
  if (!value) throw new Error('InlineEditContext is missing');
  return value;
}

/** Редакторы, которым тесно в ячейке: раскрываются поверх неё шире. */
const LONG_TYPES = new Set(['textarea', 'multipicklist', 'lookup', 'masterdetail']);

const FOCUSABLE =
  'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

/**
 * Клавиша редактора во всплывающем окне — клавиша ячейки: грид не видит событий своих порталов,
 * а Enter, Tab и Escape завершают или отменяют правку (как у длинного текста грида).
 */
function forwardToCell(api: GridApi, id: string | number, field: string, event: KeyboardEvent<HTMLElement>) {
  if (api.state.focus.cell === null) api.setCellFocus(id, field);
  api.publishEvent('cellKeyDown', api.getCellParams(id, field), event);
}

/** Редактор ячейки: тот же элемент ввода, что на форме, плюс флажок «Apply to N selected records». */
export function CellEditor({ params, field }: { params: GridRenderEditCellParams<RecordData>; field: FieldMeta }) {
  const inline = useInlineEdit();
  const { api } = params;
  const rowId = params.id;
  const id = String(rowId);
  const [form, setForm] = useState<FormValue>(() => toFormValue(field, params.value));
  const [apply, setApply] = useState(false);
  /** Записи, выбранные здесь: их названия видны сразу, а не после завершения правки. */
  const [pickedNames, setPickedNames] = useState<NameMap>({});
  const bodyRef = useRef<HTMLDivElement | null>(null);
  const refocus = useRef(false);
  const [anchor, setAnchor] = useState<HTMLDivElement | null>(null);
  const anchorRef = useCallback((node: HTMLDivElement | null) => setAnchor(node), []);
  const inputId = useId();
  const errorId = useId();
  const offer = inline.applyOffer(id);
  const popup = LONG_TYPES.has(field.type) || offer !== null;
  /** Набранное прошлой правкой, с которым запись не сохранилась: поиск продолжается с него. */
  const [before] = useState(() => inline.edits.get(id)?.unchosen?.[field.name] ?? '');
  const [typed, setTyped] = useState(before);
  const problem = typed !== '' && typed === before ? UNCHOSEN : (validateValues(inline.ctx.describe, { [field.name]: form })?.message ?? null);
  const value = fromFormValue(field, form);
  const summary = offer !== null && apply && typed.trim() === '' ? inline.previewApply({ id, field: field.name, value, apply }) : null;
  const { editor } = inline;

  // Список узнаёт, какая ячейка правится, до того, как грид завершит правку.
  useLayoutEffect(() => {
    editor.current = { id, field: field.name, apply: false, picked: null, typed: before };
    return () => {
      if (editor.current?.id === id && editor.current.field === field.name) editor.current = null;
    };
  }, [editor, id, field.name, before]);

  // Редактор в ячейке фокусируется сам: грид оставляет фокус на ячейке, если он уже в ней.
  const inCellRef = useRef<HTMLDivElement | null>(null);
  useLayoutEffect(() => {
    const target = inCellRef.current?.querySelector<HTMLElement>(FOCUSABLE);
    if (!target) return;
    target.focus({ preventScroll: true });
    if (target instanceof HTMLInputElement && target.type === 'text') {
      target.setSelectionRange(target.value.length, target.value.length);
    }
  }, []);

  // Выбранная запись заменила поле поиска плашкой: фокус, который был в поле, ушёл бы на `body`,
  // и Enter и Escape окна перестали бы работать. Он переходит на само окно.
  useLayoutEffect(() => {
    if (!refocus.current) return;
    refocus.current = false;
    bodyRef.current?.focus({ preventScroll: true });
  }, [form]);

  const change = (next: FormValue, lookupName?: string) => {
    setForm(next);
    const current = editor.current;
    if (typeof next === 'string' && lookupName !== undefined) {
      if (current) current.picked = next === '' ? null : { id: next, name: lookupName, object: field.references ?? '' };
      if (next !== '') {
        setPickedNames((names) => ({ ...names, ...pickedName(field, next, lookupName) }));
        refocus.current = true;
      }
    }
    // Колонка правимых полей не разбирает значение (`valueParser` в `buildColumns`): оно уже в виде для API.
    void api.setEditCellValue({ id: rowId, field: field.name, value: fromFormValue(field, next) });
  };

  const control = (
    <FieldControl
      id={inputId}
      field={field}
      values={{ ...inline.rowValues(id), [field.name]: form }}
      fields={inline.ctx.describe.fields}
      names={{ ...inline.names, ...pickedNames }}
      invalid={problem !== null}
      label={field.label}
      describedBy={problem === null ? undefined : errorId}
      onChange={change}
      typed={before}
      onTyped={(text) => {
        setTyped(text);
        if (editor.current) editor.current.typed = text;
      }}
    />
  );

  if (!popup) {
    return (
      <div ref={inCellRef} className="cell-editor" title={problem ?? undefined}>
        {control}
        {problem && (
          <span id={errorId} hidden>
            {problem}
          </span>
        )}
      </div>
    );
  }

  const onKeyDown = (event: KeyboardEvent<HTMLElement>) => {
    if (event.nativeEvent.isComposing) return;
    const target = event.target as HTMLElement;
    if (event.key === 'Enter') {
      // У многострочного текста Enter — новая строка; кнопка (очистить ссылку) нажимается сама.
      if (target instanceof HTMLTextAreaElement || target instanceof HTMLButtonElement) return;
      event.preventDefault();
      // Список ещё ищет или пуст: правка не кончается, пока запись не выбрали или не стёрли набранное.
      if (editor.current?.typed.trim()) return;
      forwardToCell(api, rowId, field.name, event);
    } else if (event.key === 'Escape') {
      forwardToCell(api, rowId, field.name, event);
    } else if (event.key === 'Tab') {
      // Tab ходит по флажкам окна; за последним (перед первым) — завершает правку.
      const focusable = Array.from(event.currentTarget.querySelectorAll<HTMLElement>(FOCUSABLE));
      const index = focusable.indexOf(target);
      if (index === -1 && focusable.length > 0) {
        // Фокус на самом окне (после выбора записи): Tab входит в окно, а не завершает правку.
        event.preventDefault();
        focusable[event.shiftKey ? focusable.length - 1 : 0]?.focus();
        return;
      }
      const inside = event.shiftKey ? index > 0 : index !== -1 && index < focusable.length - 1;
      if (inside) return;
      event.preventDefault();
      forwardToCell(api, rowId, field.name, event);
    }
  };

  return (
    <div ref={anchorRef} className="cell-editor-anchor">
      <span className="cell-editor-value">{String(formatShort(field, form))}</span>
      <GridPopup
        open
        anchorEl={anchor}
        placement="over-start"
        focusMode="panel"
        hideWhenAnchorClipped
        role="dialog"
        aria-label={t('Edit {field}', { field: field.label })}
        className="cell-editor-popup"
        style={{ minWidth: Math.max(params.colDef.computedWidth ?? 0, LONG_TYPES.has(field.type) ? 320 : 240) }}
        onClose={(reason) => {
          // Escape и Tab приходят клавишей; щелчок мимо окна — как уход фокуса из ячейки.
          if (reason !== 'clickAway') return;
          api.publishEvent('cellEditStop', { ...api.getCellParams(rowId, field.name), reason: GridCellEditStopReasons.cellFocusOut });
        }}
        onKeyDown={onKeyDown}
      >
        <div className="cell-editor-body" ref={bodyRef} tabIndex={-1}>
          {control}
          {problem && (
            <div className="field-error" id={errorId}>
              {problem}
            </div>
          )}
          {offer !== null && (
            <label className="cell-editor-apply">
              <input
                type="checkbox"
                checked={apply}
                onChange={(e) => {
                  setApply(e.target.checked);
                  if (editor.current) editor.current.apply = e.target.checked;
                }}
              />
              {t('{count, plural, one {Apply to # selected records} other {Apply to # selected records}}', { count: offer })}
            </label>
          )}
          {summary && <div className="hint">{applySummaryText(summary)}</div>}
        </div>
      </GridPopup>
    </div>
  );
}

/** Значение под окном редактора, пока оно открыто: то, что в нём сейчас. */
function formatShort(field: FieldMeta, form: FormValue): string {
  if (Array.isArray(form)) return form.join('; ');
  if (typeof form === 'boolean') return form ? t('Yes') : t('No');
  return field.type === 'lookup' || field.type === 'masterdetail' ? '' : form;
}

/**
 * Сообщение ячейки для скринридера: `aria-describedby` у самой ячейки грида. Грид не даёт задать
 * её атрибуты, поэтому он ставится на ближайший `gridcell` и снимается вместе с сообщением.
 */
function useCellDescription(ref: MutableRefObject<HTMLElement | null>, describedBy: string | null) {
  useEffect(() => {
    const cell = ref.current?.closest<HTMLElement>('[role="gridcell"]');
    if (!cell || describedBy === null) return;
    cell.setAttribute('aria-describedby', describedBy);
    return () => {
      if (cell.getAttribute('aria-describedby') === describedBy) cell.removeAttribute('aria-describedby');
    };
  }, [ref, describedBy]);
}

/** Ячейка правимой колонки: изменённая — подсвечена, с ошибкой — в красной рамке и с подсказкой. */
export function CellView({
  row,
  field,
  api,
  editable,
  children,
}: {
  row: RecordData;
  field: FieldMeta;
  api: GridApi;
  /** Правится ли эта ячейка этой записи: у чужой или конвертированной карандаша нет. */
  editable: boolean;
  children: ReactNode;
}) {
  const inline = useInlineEdit();
  const edit = inline.edits.get(row.id);
  const changed = edit !== undefined && field.name in edit.values && !sameFieldValue(field, edit.values[field.name], edit.base[field.name]);
  const error = edit === undefined ? null : cellError(inline.ctx, inline.edits, inline.errors, row.id, field.name);
  const ref = useRef<HTMLSpanElement | null>(null);
  const errorId = useId();
  useCellDescription(ref, error === null ? null : errorId);
  // Карандаш — настоящая кнопка: правка мышью и там, где двойной щелчок занят ссылкой. С клавиатуры —
  // Enter и F2, поэтому из порядка Tab кнопка исключена: он не должен ломать ходьбу по гриду.
  const pencil = editable && (
    <button
      type="button"
      className="cell-pencil"
      tabIndex={-1}
      aria-label={t('Edit {field}', { field: field.label })}
      onClick={(event) => {
        event.stopPropagation();
        api.setCellFocus(row.id, field.name);
        api.startCellEditMode({ id: row.id, field: field.name });
      }}
      onDoubleClick={(event) => event.stopPropagation()}
    >
      ✎
    </button>
  );
  if (!changed && error === null) {
    return pencil ? (
      <span className="cell-with-pencil">
        <span className="cell-edited-value">{children}</span>
        {pencil}
      </span>
    ) : (
      <>{children}</>
    );
  }
  return (
    <span
      ref={ref}
      className={`cell-edited${error === null ? '' : ' cell-invalid'}`}
      data-changed={changed || undefined}
      title={error ?? undefined}
    >
      <span className="cell-edited-value">{children}</span>
      {changed && <span className="visually-hidden">{` ${t('(changed)')}`}</span>}
      {error !== null && (
        <span id={errorId} hidden>
          {error}
        </span>
      )}
      {pencil}
    </span>
  );
}

/** Отметка строки с правками; ошибки без поля и скрытых колонок — значком с подсказкой. */
export function RowMarker({ row }: { row: RecordData }) {
  const inline = useInlineEdit();
  const edited = inline.edits.has(row.id);
  const messages = edited
    ? markerMessages(inline.ctx, inline.edits, inline.errors, row.id, inline.visible, inline.labelOf)
    : [];
  const ref = useRef<HTMLSpanElement | null>(null);
  const errorId = useId();
  const text = messages.join('\n');
  useCellDescription(ref, messages.length > 0 ? errorId : null);
  if (!edited) return null;
  return (
    <span ref={ref} className={`row-marker${messages.length > 0 ? ' row-marker-error' : ''}`} title={text || t('Changed')}>
      <span aria-hidden="true">{messages.length > 0 ? '!' : '●'}</span>
      <span className="visually-hidden">{messages.length > 0 ? t('Not saved') : t('Changed')}</span>
      {messages.length > 0 && (
        <span id={errorId} hidden>
          {text}
        </span>
      )}
    </span>
  );
}
