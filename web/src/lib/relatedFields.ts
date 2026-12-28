// Поля связанных записей в списке: колонка «Account › Industry», отбор и порядок по ней.
//
// Поле связанной записи описывается так же, как собственное, только имя у него
// составное — `account_id.industry`. Под этим же именем сервер присылает его
// значение, поэтому остальная логика списка о связях почти не знает.

import type { FieldMeta, ObjectDescribe, ObjectInfo } from '../api';
import { farCurrency } from './currencies';
import { availableListFields, detailFields, isReference, listFields } from './fields';
import { t } from './i18n';

/**
 * Ссылки, поля которых доступны списку. Без «кто создал и изменил»: иначе
 * список полей в фильтре вырос бы вдвое. Объекты, которые пользователю читать
 * нельзя, сервер не примет.
 */
function links(describe: ObjectDescribe, objects: ObjectInfo[]): (FieldMeta & { references: string })[] {
  const readable = new Set(objects.map((o) => o.name));
  return detailFields(describe).flatMap((f) =>
    isReference(f) && f.references !== null && readable.has(f.references) ? [{ ...f, references: f.references }] : [],
  );
}

/** Объекты, описания которых нужны для таких полей. */
export function relatedObjects(describe: ObjectDescribe, objects: ObjectInfo[]): string[] {
  return [...new Set(links(describe, objects).map((f) => f.references))];
}

/** То же для списка: ещё и объект, у которого валюта его сумм, если до неё две ссылки. */
export function listedObjects(describe: ObjectDescribe, objects: ObjectInfo[]): string[] {
  const holder = farCurrency(describe.name)?.object;
  return [...new Set([...relatedObjects(describe, objects), ...objects.filter((o) => o.name === holder).map((o) => o.name)])];
}

/** Атрибуты продуктов как поля: «Attributes › RAM», имя — `attr.ram`. */
function attributeFields(describe: ObjectDescribe): FieldMeta[] {
  return (describe.attributes ?? []).map((f) => ({ ...f, label: t('Attributes › {attribute}', { attribute: f.label }) }));
}

/** Атрибуты самой записи и поля связанных записей, по порядку ссылок. */
export function relatedFields(
  describe: ObjectDescribe,
  objects: ObjectInfo[],
  describes: ObjectDescribe[],
): FieldMeta[] {
  const far = links(describe, objects).flatMap((link) => {
    const target = describes.find((d) => d.name === link.references);
    if (!target) return [];
    return [...availableListFields(target), ...attributeFields(target)].map((f) => ({
      ...f,
      name: `${link.name}.${f.name}`,
      label: `${link.label} › ${f.label}`,
    }));
  });
  return [...attributeFields(describe), ...far];
}

/** Есть ли у поля точка в имени, то есть принадлежит ли оно связанной записи. */
export function isRelated(name: string): boolean {
  return name.includes('.');
}

/** Из чего складывается список: все доступные ему поля и те, что показаны без настройки. */
export interface ListFields {
  available: FieldMeta[];
  standard: string[];
  /** Валюта сумм, до которой две ссылки, если она открыта: список просит её у сервера, а колонкой не предлагает. */
  far?: string | null;
}

export function allListFields(
  describe: ObjectDescribe,
  objects: ObjectInfo[],
  describes: ObjectDescribe[],
): ListFields {
  const available = [...availableListFields(describe), ...relatedFields(describe, objects, describes)];
  const far = farCurrency(describe.name);
  const open = far && available.some((f) => f.name === far.link) && describes.find((d) => d.name === far.object)?.fields.some((f) => f.name === far.field);
  return { available, standard: listFields(describe).map((f) => f.name), far: open ? far.path : null };
}

/** Поля одной записи: самой (`link` пуст) или той, на которую ведёт ссылка. */
export interface FieldGroup {
  link: string;
  label: string;
  fields: string[];
}

/** Поля списка по группам для выбора колонок. */
export function fieldGroups(describe: ObjectDescribe, available: FieldMeta[]): FieldGroup[] {
  const groups = new Map<string, FieldGroup>([['', { link: '', label: describe.label, fields: [] }]]);
  for (const { name } of available) {
    const link = isRelated(name) ? name.slice(0, name.indexOf('.')) : '';
    let group = groups.get(link);
    if (!group) {
      const label = link === 'attr' ? t('Attributes') : (available.find((f) => f.name === link)?.label ?? link);
      group = { link, label, fields: [] };
      groups.set(link, group);
    }
    group.fields.push(name);
  }
  return [...groups.values()];
}

/**
 * Можно ли сортировать по полю. Ссылка сортируется по названию записи за ней,
 * а оно доступно, только если пользователь читает её объект.
 */
export function canSort(field: FieldMeta, objects: ObjectInfo[]): boolean {
  if (isReference(field)) return objects.some((o) => o.name === field.references);
  return field.type !== 'multipicklist' && field.type !== 'attributes';
}

/**
 * Порядок из представления или ссылки коллеги, если пользователю доступны нужные
 * для него записи, иначе — по названию: от порядка состав списка не зависит,
 * и отказывать из-за него незачем.
 */
export function usableSort(sort: string, available: FieldMeta[], objects: ObjectInfo[]): string {
  const name = sort.replace(/^-/, '');
  const link = name.split('.')[0];
  const closed = available.some(
    (f) => (f.name === name || f.name === link) && isReference(f) && !canSort(f, objects),
  );
  return closed ? 'name' : sort;
}
