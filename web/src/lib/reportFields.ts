import { api, type FieldMeta, type ObjectInfo } from '../api';
import { allListFields, relatedObjects } from './relatedFields';

/** Поля отчёта по объекту: свои, атрибуты и поля записей за ссылками. */
export async function loadReportFields(object: string, objects: ObjectInfo[], signal?: AbortSignal): Promise<FieldMeta[]> {
  const describe = await api.describe(object, signal);
  const related = await Promise.all(relatedObjects(describe, objects).map((name) => api.describe(name, signal)));
  return allListFields(describe, objects, related).available;
}
