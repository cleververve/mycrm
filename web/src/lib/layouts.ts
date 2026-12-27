// Секции формы записи и поля в них: чистая логика, без React и без сети.
//
// Секция — поля в порядке показа; у секции и у поля могут быть условия
// видимости (`lib/visibility.ts`). Секции стоят на странице записи — в областях
// и во вкладках (`lib/page.ts`); правки полей здесь работают с секциями страницы
// по порядку обхода (`pageLayout`, `editSections`). Стандартные секции, из
// которых собрана стандартная страница, строит `defaultLayout`.

import type { FieldMeta, LayoutSection, ListFilter, NameMap, ObjectDescribe, RecordLayout } from '../api';
import { describeLogic, parseLogic } from './conditionLogic';
import { detailFields, editableFields, fromFormValue, systemInfoFields, type FormValues } from './fields';
import { describeCondition } from './filters';
import { msg, t } from './i18n';
import { standardTitle } from './languages';
import { CONVERSION_FIELDS, LEAD_OBJECT } from './leads';
import { matchesFilter, type VisibilityContext } from './visibility';

/** Сколько колонок бывает у секции. */
export const COLUMN_CHOICES = [1, 2, 3];

/** Столько колонок у секций стандартной формы: больше на страницу не помещается. */
const DEFAULT_COLUMNS = 3;
/** Столько — у секции, которую добавляет администратор. */
const NEW_SECTION_COLUMNS = 2;

/** Секции, а с ними и всё, что редактор хранит при них сверх макета (ключи для React). */
interface Layout<S extends LayoutSection = LayoutSection> {
  sections: S[];
}

const always = (names: string[]) => names.map((field) => ({ field, visibility: null }));

/**
 * Стандартные секции: поля в порядке описания объекта, отдельно — кто и когда
 * создал и изменил запись. У лида поля конвертации собраны в секцию, которая
 * видна только у конвертированного: до конвертации они пусты.
 */
export function defaultLayout(describe: ObjectDescribe): RecordLayout {
  const details = detailFields(describe).map((f) => f.name);
  const converted = describe.name === LEAD_OBJECT ? details.filter((name) => CONVERSION_FIELDS.has(name)) : [];
  const sections: LayoutSection[] = [
    {
      label: standardTitle(msg('Details')),
      columns: DEFAULT_COLUMNS,
      visibility: null,
      fields: always(details.filter((name) => !converted.includes(name))),
    },
  ];
  if (converted.length > 0) {
    sections.push({
      label: standardTitle(msg('Conversion')),
      columns: DEFAULT_COLUMNS,
      visibility: { conditions: [{ field: 'is_converted', op: 'eq', value: true }] },
      fields: always(converted),
    });
  }
  const system = systemInfoFields(describe).map((f) => f.name);
  if (system.length > 0) {
    sections.push({ label: standardTitle(msg('System Information')), columns: DEFAULT_COLUMNS, visibility: null, fields: always(system) });
  }
  return { sections };
}

/** Поля, которые можно поставить на форму. */
export function placeableFields(describe: ObjectDescribe): FieldMeta[] {
  return [...detailFields(describe), ...systemInfoFields(describe)];
}

/** Имена полей, стоящих на форме. */
export function placedNames(layout: Layout): Set<string> {
  return new Set(layout.sections.flatMap((s) => s.fields.map((f) => f.field)));
}

/** Поля, которых на форме нет: их можно добавить. */
export function unplacedFields(describe: ObjectDescribe, layout: Layout): FieldMeta[] {
  const placed = placedNames(layout);
  return placeableFields(describe).filter((f) => !placed.has(f.name));
}

/**
 * Обязательные поля, которых на форме нет: новую запись без них не сохранить,
 * если значение не подставит база или триггер.
 */
export function missingRequired(describe: ObjectDescribe, layout: Layout): FieldMeta[] {
  return unplacedFields(describe, layout).filter((f) => f.required && !f.read_only);
}

// --- Показ --------------------------------------------------------------------

/** Секция формы, готовая к показу: только то, что сейчас видно. */
export interface ShownSection {
  /** Номер секции на странице в порядке обхода: не меняется, когда соседние секции прячутся. */
  index: number;
  label: string;
  columns: number;
  fields: FieldMeta[];
}

/**
 * Что секция показывает для записи `record`; `null` — ничего. Условия
 * считаются по всем полям объекта, а показываются только поля из `shown` — в
 * форме правки это те, что можно менять. Секция без видимых полей не показывается.
 */
export function shownSection(
  section: LayoutSection,
  index: number,
  describe: ObjectDescribe,
  record: Record<string, unknown>,
  context: VisibilityContext,
  shown: FieldMeta[] = describe.fields,
): ShownSection | null {
  const visible = (filter: ListFilter | null) => matchesFilter(filter, record, describe.fields, context);
  if (!visible(section.visibility)) return null;
  const byName = new Map(shown.map((f) => [f.name, f]));
  const fields = section.fields.flatMap((item) => {
    const field = byName.get(item.field);
    return field && visible(item.visibility) ? [field] : [];
  });
  return fields.length > 0 ? { index, label: section.label, columns: section.columns, fields } : null;
}

/**
 * Запись, какой она станет, если форму сохранить: по ней условия видимости
 * считаются во время правки. Поля, которых в форме нет, остаются как в записи.
 */
export function formRecord(
  describe: ObjectDescribe,
  record: Record<string, unknown> | null,
  values: FormValues,
): Record<string, unknown> {
  const next: Record<string, unknown> = { ...record };
  // Флажок, которого в форме новой записи нет, поставит база: пустым он не бывает.
  for (const field of record ? [] : describe.fields.filter((f) => f.type === 'checkbox')) {
    next[field.name] = field.default_checked === true;
  }
  for (const field of editableFields(describe)) {
    const value = values[field.name];
    if (value !== undefined) next[field.name] = fromFormValue(field, value);
  }
  return next;
}

// --- Условия словами -----------------------------------------------------------

/** Условия видимости одной фразой: «Industry is Banking and Converted is Yes». */
export function describeVisibility(filter: ListFilter | null, fields: FieldMeta[], names: NameMap): string {
  if (!filter || filter.conditions.length === 0) return t('Always shown');
  const texts = filter.conditions.map((c) => describeCondition(c, fields, names));
  if (filter.expression != null) {
    const { tree } = parseLogic(filter.expression, texts.length);
    return tree ? t('Shown when {conditions}', { conditions: describeLogic(tree, (n) => texts[n - 1] ?? '') }) : t('The condition logic has an error');
  }
  return t('Shown when {conditions}', { conditions: texts.join(` ${filter.logic === 'or' ? t('or') : t('and')} `) });
}

// --- Правка формы ---------------------------------------------------------------

/** Пустая секция с названием, которого на форме ещё нет. */
export function newSection(layout: Layout): LayoutSection {
  const taken = new Set(layout.sections.map((s) => s.label.trim().toLowerCase()));
  let label = 'New Section';
  for (let n = 2; taken.has(label.toLowerCase()); n += 1) label = `New Section ${n}`;
  return { label, columns: NEW_SECTION_COLUMNS, visibility: null, fields: [] };
}

function swap<T>(items: T[], index: number, delta: number): T[] {
  const target = index + delta;
  const moved = items[index];
  const other = items[target];
  if (moved === undefined || other === undefined) return items;
  const next = [...items];
  next[index] = other;
  next[target] = moved;
  return next;
}

function mapSection<S extends LayoutSection>(layout: Layout<S>, index: number, change: (section: S) => S): Layout<S> {
  return { sections: layout.sections.map((s, i) => (i === index ? change(s) : s)) };
}

/** Меняет свойства секции: название, число колонок, условия видимости. */
export function patchSection<S extends LayoutSection>(
  layout: Layout<S>,
  index: number,
  change: Partial<Pick<LayoutSection, 'label' | 'columns' | 'visibility'>>,
): Layout<S> {
  return mapSection(layout, index, (s) => ({ ...s, ...change }));
}

/** Где на форме стоит поле: номер секции и место в ней. */
function locate(layout: Layout, name: string): { section: number; index: number } | null {
  for (const [section, s] of layout.sections.entries()) {
    const index = s.fields.findIndex((f) => f.field === name);
    if (index >= 0) return { section, index };
  }
  return null;
}

/** Ставит поле в конец секции; стоявшее в другом месте переезжает вместе со своими условиями. */
export function placeField<S extends LayoutSection>(layout: Layout<S>, name: string, section: number): Layout<S> {
  const at = locate(layout, name);
  if (at?.section === section || !layout.sections[section]) return layout;
  const item = at ? layout.sections[at.section]?.fields[at.index] : undefined;
  const without = removeField(layout, name);
  return mapSection(without, section, (s) => ({
    ...s,
    fields: [...s.fields, item ?? { field: name, visibility: null }],
  }));
}

/**
 * Ставит поле в секцию `section` перед полем `before` (`null` — в конец): так его кладёт
 * перетаскивание. Стоявшее на форме поле переезжает со своими условиями, новое встаёт без них.
 */
export function placeFieldBefore<S extends LayoutSection>(
  layout: Layout<S>,
  name: string,
  section: number,
  before: string | null,
): Layout<S> {
  if (before === name || !layout.sections[section]) return layout;
  const at = locate(layout, name);
  const item = (at && layout.sections[at.section]?.fields[at.index]) || { field: name, visibility: null };
  const without = removeField(layout, name);
  return mapSection(without, section, (s) => {
    const fields = [...s.fields];
    const index = before === null ? -1 : fields.findIndex((f) => f.field === before);
    fields.splice(index < 0 ? fields.length : index, 0, item);
    return { ...s, fields };
  });
}

/** Убирает поле с формы. */
export function removeField<S extends LayoutSection>(layout: Layout<S>, name: string): Layout<S> {
  const at = locate(layout, name);
  if (!at) return layout;
  return mapSection(layout, at.section, (s) => ({ ...s, fields: s.fields.filter((f) => f.field !== name) }));
}

/** Сдвигает поле на `delta` мест внутри его секции; за край не уходит. */
export function moveField<S extends LayoutSection>(layout: Layout<S>, name: string, delta: number): Layout<S> {
  const at = locate(layout, name);
  if (!at) return layout;
  return mapSection(layout, at.section, (s) => ({ ...s, fields: swap(s.fields, at.index, delta) }));
}

/** Задаёт условия видимости поля; `null` — показывать всегда. */
export function setFieldVisibility<S extends LayoutSection>(
  layout: Layout<S>,
  name: string,
  visibility: ListFilter | null,
): Layout<S> {
  const at = locate(layout, name);
  if (!at) return layout;
  return mapSection(layout, at.section, (s) => ({
    ...s,
    fields: s.fields.map((f) => (f.field === name ? { ...f, visibility } : f)),
  }));
}
