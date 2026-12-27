// Окружение пользовательских триггеров. Выполняется перед скриптом триггера в том
// же движке; `__host` — единственная связь с сервером: строка JSON туда и обратно.
(function (inputText) {
  'use strict';
  const host = globalThis.__host;
  delete globalThis.__host;
  // Скрипт синхронный: обещание, которого никто не дождётся, терялось бы молча.
  delete globalThis.Promise;

  const input = JSON.parse(inputText);

  // Текст ошибки CRM переводится на язык пользователя, текст движка и самого триггера — нет: их отличает `ours`.
  const mistake = (message) => Object.assign(new TypeError(message), { ours: true });

  // Свои копии: скрипт вправе подменить что угодно в `JSON` и `String`.
  const stringify = JSON.stringify;
  const isWhole = Function.prototype.call.bind(String.prototype.isWellFormed);
  const toJson = (value) =>
    stringify(value, (key, v) => {
      // Половину символа из двух частей не передать ни базе, ни серверу.
      if (typeof v === 'string' && !isWhole(v)) {
        const hint = "cut the text with [...text].slice(0, n).join('')";
        throw mistake(
          key
            ? `"${key}" has half of a character, such as an emoji cut in two: ${hint}`
            : `the text has half of a character, such as an emoji cut in two: ${hint}`,
        );
      }
      if (typeof v === 'number' && !Number.isFinite(v)) {
        throw mistake(key ? `"${key}" is ${v}: not a number that can be saved` : `${v}: not a number that can be saved`);
      }
      return v;
    });

  const call = (request) => {
    const answer = JSON.parse(host(toJson(request)));
    if (answer.error) {
      const error = new Error(answer.error.message);
      error.code = answer.error.code;
      error.ours = true;
      error.foreign = answer.error.foreign;
      error.field = answer.error.field;
      if (answer.error.index !== null && answer.error.index !== undefined) error.index = answer.error.index;
      // Отказ вложенного триггера остаётся отказом, а не ошибкой этого скрипта.
      if (error.code === 'trigger_rejected') error.rejected = { message: error.message, field: null };
      error.nested = ['trigger_failed', 'flow_unavailable'].includes(error.code);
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
    const unknown = (name) => mistake(`unknown field "${name}" of "${object}"`);
    return new Proxy(target, {
      get(fields, name) {
        if (typeof name !== 'string' || name in fields || name === 'toJSON') return fields[name];
        throw unknown(name);
      },
      set(fields, name, value) {
        if (!Object.hasOwn(fields, name)) throw unknown(String(name));
        if (!writable) throw mistake(`cannot change "${name}": ${whyNot}`);
        if (!writable.has(name)) throw mistake(`field "${name}" is read-only`);
        fields[name] = value === undefined ? null : value;
        return true;
      },
      deleteProperty(fields, name) {
        throw mistake(`cannot delete field "${String(name)}": assign null to clear it`);
      },
      defineProperty() {
        throw mistake('cannot define new fields');
      },
    });
  };

  const fetched = (record, object) => wrap(record, object, null, `use db.update('${object}', id, values)`);

  // Пакетный триггер (`scope: 'batch'`) получает все записи пачки разом: `records`.
  const batch = input.scope === 'batch';
  const saving = input.writable ? new Set(input.writable) : null;
  const whyNot = input.timing === 'after' ? 'the record is already saved, use db.update' : 'the record is being deleted';
  const sources = batch ? input.records : [input.record];
  // Значения до скрипта: массивы он может менять на месте.
  const initial = sources.map((source) =>
    Object.fromEntries(Object.entries(source).map(([name, value]) => [name, toJson(value)])),
  );
  const wrapped = sources.map((source) => wrap(source, input.object, saving, whyNot));
  const previous = (values) => wrap(values, input.object, null, 'these are the previous values');

  /** `where` — равенство полей, `filter` — условия в формате фильтров списка. */
  const selection = (options = {}) => {
    const known = ['where', 'filter', 'logic', 'sort', 'limit', 'offset'];
    for (const key of Object.keys(options)) {
      if (!known.includes(key)) throw mistake(`unknown option "${key}"; use ${known.join(', ')}`);
    }
    const where = Object.entries(options.where ?? {}).map(([field, value]) => {
      if (value === undefined) throw mistake(`where: "${field}" is undefined`);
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

  // Массив в db.insert / db.update / db.delete — одна пачка: всё или ничего, ошибка называет `index`.
  const db = Object.freeze({
    get: (object, id) => fetched(call({ op: 'get', object, id }), object),
    query: (object, options) =>
      call({ op: 'query', object, ...selection(options) }).map((found) => fetched(found, object)),
    count: (object, options) => call({ op: 'count', object, ...selection(options) }),
    insert: (object, values) => {
      const saved = call({ op: 'insert', object, values });
      return Array.isArray(values) ? saved.map((one) => fetched(one, object)) : fetched(saved, object);
    },
    update: (object, id, values) =>
      Array.isArray(id)
        ? call({ op: 'update', object, values: id }).map((one) => fetched(one, object))
        : fetched(call({ op: 'update', object, id, values }), object),
    delete: (object, id) => {
      call({ op: 'delete', object, id });
    },
  });

  const needsMessage = (message) => {
    if (typeof message !== 'string' || message.trim() === '') throw mistake('fail() needs a message');
  };
  const knownField = (source, field) => {
    if (field !== undefined && field !== null && !Object.hasOwn(source, field)) {
      throw mistake(`fail(): unknown field "${field}"`);
    }
  };
  const differs = (source, before, field) => {
    if (!Object.hasOwn(source, field)) throw mistake(`changed(): unknown field "${field}"`);
    const was = before ? before[field] : null;
    return toJson(source[field] ?? null) !== toJson(was ?? null);
  };

  // Построчный: `fail()` прерывает скрипт.
  const failRecord = (message, field) => {
    needsMessage(message);
    knownField(input.record, field);
    const error = new Error(message);
    error.rejected = { message, field: field ?? null };
    throw error;
  };

  // Пакетный: `fail(record, …)` отклоняет одну запись, и скрипт идёт дальше.
  const positions = new Map(wrapped.map((one, index) => [one, index]));
  const position = (record, name) => {
    const index = positions.get(record);
    if (index === undefined) throw mistake(`${name}(): the first argument must be one of records`);
    return index;
  };
  const rejected = new Map();
  const failOne = (record, message, field) => {
    const index = position(record, 'fail');
    needsMessage(message);
    knownField(sources[index], field);
    const rejection = rejected.get(index) ?? { index, messages: [] };
    rejection.messages.push({ message, field: field ?? null });
    rejected.set(index, rejection);
  };
  const olds = input.old ?? {};
  const changedOne = (record, field) => {
    const source = sources[position(record, 'changed')];
    return differs(source, source.id === null ? null : olds[source.id], field);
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

  /** Надпись со страницы «Custom labels» на языке пользователя; `{name}` в ней заменяется из `values`. */
  const label = (name, values = {}) =>
    call({ op: 'label', name }).replace(/\{(\w+)\}/g, (whole, key) => (Object.hasOwn(values, key) ? String(values[key]) : whole));

  Object.assign(globalThis, {
    event: input.event,
    user: Object.freeze(input.user),
    db,
    today,
    label,
    console: Object.freeze({ log, info: log, warn: log, error: log, debug: log }),
  });
  if (batch) {
    Object.assign(globalThis, {
      records: Object.freeze(wrapped),
      old: Object.freeze(Object.fromEntries(Object.entries(olds).map(([id, values]) => [id, previous(values)]))),
      fail: failOne,
      changed: changedOne,
    });
    Object.defineProperty(globalThis, 'record', {
      get() {
        throw mistake('record is not defined in a batch trigger: use records');
      },
    });
  } else {
    Object.assign(globalThis, {
      record: wrapped[0],
      old: previous(input.old),
      fail: failRecord,
      changed: (field) => differs(input.record, input.old, field),
    });
  }

  // Итог для сервера: только изменённые поля; у пакетного — по каждой записи и отказы.
  return () => {
    // Сначала записи целиком: так ошибка назовёт поле с негодным числом.
    for (const source of sources) toJson(source);
    const changes = sources.map((source, index) =>
      Object.fromEntries(Object.entries(source).filter(([name, value]) => toJson(value) !== initial[index][name])),
    );
    return toJson(batch ? { changes, rejected: [...rejected.values()] } : changes[0]);
  };
});
