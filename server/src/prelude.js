// Окружение пользовательских триггеров. Выполняется перед скриптом триггера в том
// же движке; `__host` — единственная связь с сервером: строка JSON туда и обратно.
(function (inputText) {
  'use strict';
  const host = globalThis.__host;
  delete globalThis.__host;
  // Скрипт синхронный: обещание, которого никто не дождётся, терялось бы молча.
  delete globalThis.Promise;

  const input = JSON.parse(inputText);

  const toJson = (value) =>
    JSON.stringify(value, (key, v) => {
      if (typeof v === 'number' && !Number.isFinite(v)) {
        throw new TypeError(`${key ? `"${key}" is ${v}` : v}: not a number that can be saved`);
      }
      return v;
    });

  const call = (request) => {
    const answer = JSON.parse(host(toJson(request)));
    if (answer.error) {
      const error = new Error(answer.error.message);
      error.code = answer.error.code;
      error.field = answer.error.field;
      // Отказ вложенного триггера остаётся отказом, а не ошибкой этого скрипта.
      if (error.code === 'trigger_rejected') error.rejected = { message: error.message, field: null };
      error.nested = error.code === 'trigger_failed';
      throw error;
    }
    return answer.value;
  };

  /**
   * Запись для скрипта. Опечатка в имени поля — ошибка, а не undefined; попытка
   * изменить то, что не сохранится, — тоже. `writable` — поля, которые можно менять.
   */
  const wrap = (target, object, writable, whyNot) => {
    if (target === null) return null;
    if (!writable) for (const value of Object.values(target)) if (value !== null) Object.freeze(value);
    const unknown = (name) => new TypeError(`unknown field "${name}" of "${object}"`);
    return new Proxy(target, {
      get(fields, name) {
        if (typeof name !== 'string' || name in fields || name === 'toJSON') return fields[name];
        throw unknown(name);
      },
      set(fields, name, value) {
        if (!Object.hasOwn(fields, name)) throw unknown(String(name));
        if (!writable) throw new TypeError(`cannot change "${name}": ${whyNot}`);
        if (!writable.has(name)) throw new TypeError(`field "${name}" is read-only`);
        fields[name] = value === undefined ? null : value;
        return true;
      },
      deleteProperty(fields, name) {
        throw new TypeError(`cannot delete field "${String(name)}": assign null to clear it`);
      },
      defineProperty() {
        throw new TypeError('cannot define new fields');
      },
    });
  };

  const fetched = (record, object) => wrap(record, object, null, `use db.update('${object}', id, values)`);

  const saving = input.writable ? new Set(input.writable) : null;
  const record = wrap(
    input.record,
    input.object,
    saving,
    input.timing === 'after' ? 'the record is already saved, use db.update' : 'the record is being deleted',
  );
  // Значения до скрипта: массивы он может менять на месте.
  const initial = Object.fromEntries(Object.entries(input.record).map(([name, value]) => [name, toJson(value)]));
  const old = wrap(input.old, input.object, null, 'these are the previous values');

  /** `where` — равенство полей, `filter` — условия в формате фильтров списка. */
  const selection = (options = {}) => {
    const known = ['where', 'filter', 'logic', 'sort', 'limit', 'offset'];
    for (const key of Object.keys(options)) {
      if (!known.includes(key)) throw new TypeError(`unknown option "${key}"; use ${known.join(', ')}`);
    }
    const where = Object.entries(options.where ?? {}).map(([field, value]) => {
      if (value === undefined) throw new TypeError(`where: "${field}" is undefined`);
      return value === null ? { field, op: 'empty' } : { field, op: 'eq', value };
    });
    return {
      where,
      filter: { logic: options.logic ?? 'and', conditions: options.filter ?? [] },
      sort: options.sort,
      limit: options.limit,
      offset: options.offset,
    };
  };

  const db = Object.freeze({
    get: (object, id) => fetched(call({ op: 'get', object, id }), object),
    query: (object, options) =>
      call({ op: 'query', object, ...selection(options) }).map((found) => fetched(found, object)),
    count: (object, options) => call({ op: 'count', object, ...selection(options) }),
    insert: (object, values) => fetched(call({ op: 'insert', object, values }), object),
    update: (object, id, values) => fetched(call({ op: 'update', object, id, values }), object),
    delete: (object, id) => {
      call({ op: 'delete', object, id });
    },
  });

  const fail = (message, field) => {
    if (typeof message !== 'string' || message.trim() === '') throw new TypeError('fail() needs a message');
    if (field !== undefined && field !== null && !Object.hasOwn(input.record, field)) {
      throw new TypeError(`fail(): unknown field "${field}"`);
    }
    const error = new Error(message);
    error.rejected = { message, field: field ?? null };
    throw error;
  };

  const changed = (field) => {
    if (!Object.hasOwn(input.record, field)) throw new TypeError(`changed(): unknown field "${field}"`);
    const before = input.old ? input.old[field] : null;
    return toJson(input.record[field] ?? null) !== toJson(before ?? null);
  };

  const today = (days = 0) => {
    const date = new Date();
    date.setUTCDate(date.getUTCDate() + days);
    return date.toISOString().slice(0, 10);
  };

  const text = (value) => {
    if (typeof value === 'string') return value;
    if (value instanceof Error) return `${value.name}: ${value.message}`;
    return JSON.stringify(value) ?? String(value);
  };
  const log = (...args) => {
    call({ op: 'log', text: args.map(text).join(' ') });
  };

  Object.assign(globalThis, {
    record,
    old,
    event: input.event,
    user: Object.freeze(input.user),
    db,
    fail,
    changed,
    today,
    console: Object.freeze({ log, info: log, warn: log, error: log, debug: log }),
  });

  // Итог для сервера: только изменённые поля.
  return () => {
    // Сначала вся запись: так ошибка назовёт поле с негодным числом.
    toJson(input.record);
    const changes = Object.entries(input.record).filter(([name, value]) => toJson(value) !== initial[name]);
    return toJson(Object.fromEntries(changes));
  };
});
