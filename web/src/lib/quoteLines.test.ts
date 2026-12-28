import { describe, expect, it, vi } from 'vitest';

import { ApiError, type FieldMeta, type RecordData } from '../api';
import { formatValue } from './fields';
import { setTexts } from './i18n';
import { adoptComponents, amount, calculatedLines, correction, describeChange, draftError, isTemporary, lineDraft, linesRequest, money, newLine, preferredEntry, quantityText, rebase, surprising, unlistedParts, withKept, withoutLine, type LineDraft } from './quoteLines';
import { isUncertain } from './uncertain';

const record = (id: string, more: Partial<RecordData> = {}): RecordData => ({
  id, name: id, pricebook_entry_id: 'E1', quantity: 2, term: null, discount_percent: 5, discount_amount: null, ...more,
});
const names = { E1: { object: 'pricebook_entry', name: 'Seat' } };

describe('quote lines', () => {
  const loaded = [lineDraft(record('L1'), names), lineDraft(record('L2', { discount_percent: null, discount_amount: 3 }), names)];

  it('sends nothing when nothing changed', () => {
    expect(linesRequest(loaded, loaded, false)).toBeNull();
    // Вернули прежнее значение — правки нет.
    expect(linesRequest([{ ...loaded[0]!, quantity: ' 2 ' }, loaded[1]!], loaded, false)).toBeNull();
    expect(linesRequest(loaded, loaded, true)?.body).toEqual({ lines: [], delete: [], reprice: true });
  });

  it('sends only what changed, switching the kind of discount included', () => {
    const drafts = [{ ...loaded[0]!, discountKind: 'amount' as const, discount: '7,5' }, newLine('new-1', 'E2', 'Setup')];
    expect(linesRequest(drafts, loaded, false)).toEqual({
      body: {
        lines: [
          { id: 'L1', discount_percent: null, discount_amount: '7.5' },
          { pricebook_entry_id: 'E2', quantity: '1' },
        ],
        delete: ['L2'],
        reprice: false,
      },
      keys: ['L1', 'new-1'],
      groupKeys: [],
    });
  });

  it('clears a value by sending null', () => {
    expect(linesRequest([{ ...loaded[0]!, discount: '' }, loaded[1]!], loaded, false)?.body.lines).toEqual([
      { id: 'L1', discount_percent: null },
    ]);
  });

  it('names what is wrong with a typed value', () => {
    const wrong = (more: object) => draftError({ ...newLine('n', 'E1', 'Seat'), ...more });
    expect([{}, { quantity: '2,5' }, { quantity: '.5', term: '12', discount: '100' }, { discount: '101', discountKind: 'amount' }].map(wrong)).toEqual([null, null, null, null]);
    expect([{ quantity: ' ' }, { quantity: 'x' }, { quantity: '0' }, { quantity: '-1' }, { quantity: '0.001' }, { quantity: '10000000000' }, { term: '1201' }, { term: '1.5' }, { term: '0' }, { discount: '-5' }, { discount: '101' }].map(wrong)).not.toContain(null);
  });

  it('finds a new line by its place in the request', () => {
    const answer = { quote: null, lines: [record('L1'), record('X9')], pricing: {}, withdrawn: [], line_ids: ['L1', 'X9'] };
    const found = calculatedLines(answer, ['L1', 'new-1']);
    expect([found.get('L1')?.id, found.get('new-1')?.id]).toEqual(['L1', 'X9']);
  });

  it('tells a refusal of the data from a failure worth repeating', () => {
    const errors = [new TypeError('Failed to fetch'), new ApiError(502, 'http_error', '', null), new ApiError(409, 'conflict', '', null), new ApiError(400, 'validation_failed', '', null)];
    expect(errors.map(isTemporary)).toEqual([true, true, true, false]);
    expect(errors.map(isUncertain)).toEqual([true, true, false, false]);
  });

  it('puts the changes over lines that changed on the server', () => {
    const at = (id: string, fields: Partial<LineDraft> = {}): LineDraft => ({ ...newLine(id, 'E1', 'Seat'), id, term: '1', ...fields });
    const loaded = [at('L1'), at('L2'), at('L3'), at('L4')];
    const added = [{ ...newLine('new-1', 'E2', 'Setup'), quantity: '2,0' }, newLine('new-2', 'E2', 'Setup')];
    // Мои правки: L1 — количество, L2 удалена, L3 не тронута; L4 тем временем удалили на сервере.
    const drafts = [at('L1', { quantity: '5' }), at('L3'), at('L4', { quantity: '9' }), ...added];
    const fresh = [at('L1', { discount: '10' }), at('L2'), at('L3', { quantity: '7' }), at('L5', { entryId: 'E2', quantity: '2' })];
    const { drafts: next, lost } = rebase(drafts, loaded, fresh, true);
    expect(lost).toEqual(['Seat']);
    expect(next.map((l) => [l.key, l.quantity, l.discount])).toEqual([['L1', '5', '10'], ['L3', '7', ''], ['L5', '2', ''], ['new-2', '1', '']]);
    expect(linesRequest(next, fresh, false)?.body).toEqual({ lines: [{ id: 'L1', quantity: '5' }, { pricebook_entry_id: 'E2', quantity: '1' }], delete: ['L2'], reprice: false });
    // Прошлый Save точно не дошёл: такая же строка — чужая, и своя остаётся.
    expect(rebase(drafts, loaded, fresh, false).drafts.map((l) => l.key)).toEqual(['L1', 'L3', 'L5', 'new-1', 'new-2']);
  });

  it('takes the term from the number of periods or from the last day', () => {
    const line = lineDraft(record('L1', { start_date: '2027-01-01', term: 2, end_date: null, change_type: 'New' }), names);
    const sent = (draft: LineDraft) => linesRequest([draft], [line], false)?.body.lines;
    const byDay = { ...line, termKind: 'end' as const, end: '2027-04-10' };
    expect(sent(byDay)).toEqual([{ id: 'L1', term: null, end_date: '2027-04-10' }]);
    expect([byDay, { ...byDay, end: '' }, { ...byDay, start: '' }, { ...byDay, end: '2026-12-31' }].map((d) => draftError(d) === null)).toEqual([true, false, false, false]);
    // Набранное для другого вида срока не мешает.
    expect(draftError({ ...byDay, term: 'x' })).toBeNull();
    expect(sent({ ...line, end: '2027-04-10' })).toBeUndefined();
    const own = { ...byDay, start: '2027-01-15' };
    expect(rebase([own], [line], [line], false).drafts[0]?.start).toBe('2027-01-15');
    // Та же новая строка с другим первым днём — чужая.
    const added = { ...newLine('new-1', 'E1', 'Seat'), quantity: '2', start: '2027-05-01', discount: '5' };
    expect(['2027-06-01', '2027-05-01'].map((start) => ({ ...line, key: 'L9', id: 'L9', term: '1', start })).map((l) => rebase([added], [], [l], true).drafts.length)).toEqual([2, 1]);
    // Правило поставило своё количество: сохранена всё равно наша строка.
    const made = { ...line, key: 'L9', id: 'L9', quantity: '4', term: '1', start: added.start };
    const counted = new Map([[added.key, { quantity: 4, attributes: {} } as unknown as RecordData]]);
    expect([undefined, counted].map((known) => rebase([added], [], [made], true, known).drafts.length)).toEqual([2, 1]);
    const fresh = lineDraft(record('L1', { start_date: '2027-02-01', term: 3, end_date: null, change_type: 'New' }), names);
    expect(rebase([byDay], [line], [fresh], false).drafts[0]).toMatchObject({ start: '2027-02-01', termKind: 'end', end: '2027-04-10' });
  });

  it('cancels a subscription with zero and leaves its last day alone', () => {
    const line = lineDraft(record('L1', { change_type: 'No change', start_date: '2027-03-01', end_date: '2027-12-31' }), names);
    expect([draftError({ ...line, quantity: '0' }), draftError({ ...line, quantity: '-1' }) === null]).toEqual([null, false]);
    expect(linesRequest([{ ...line, quantity: '0', start: '2027-04-01' }], [line], false)?.body.lines).toEqual([{ id: 'L1', quantity: '0', start_date: '2027-04-01' }]);
    expect(lineDraft(record('L1', { change_type: 'Changed renewal' }), names).amendment).toBe(false);
    // Вид строки скрыт от пользователя — его выдаёт сама ссылка на подписку.
    const hidden = [false, true].map((is_renewal) => lineDraft(record('L1', { subscription_id: 'S1', is_renewal }), names).amendment);
    expect(hidden).toEqual([true, false]);
  });

  it('tells what a line does to a subscription', () => {
    const line = record('L1', { change_type: 'Increase', prior_quantity: 9, prior_price: 900, total_price: -40 });
    expect([line, { ...line, prior_price: undefined }, record('L2', { change_type: 'New' }), undefined].map(describeChange)).toEqual(['Increase, was 9 × 900.00', 'Increase, was 9', '', '']);
    expect([line, { ...line, total_price: 40 }, { ...line, change_type: 'Decrease', total_price: 22 }, { ...line, change_type: 'Decrease' }].map(surprising)).toEqual([true, false, true, false]);
  });

  it('shows money with at least two decimals and nothing for no value', () => {
    expect([money(1234.5, 'EUR'), money('49.45'), money(0.333333), money(null), money(null, 'EUR'), money('', 'EUR'), money(0, 'EUR'), money(1, null)]).toEqual(['1,234.50 EUR', '49.45', '0.333333', '', '', '', '0.00 EUR', '1.00']);
  });

  it('groups the digits of a quantity in the language of the user and loses none of them', () => {
    expect(['1200.00', 1200.5, '0.0001', 0, '12345678901234567.25', null, undefined, ''].map(quantityText)).toEqual(['1,200', '1,200.5', '0.0001', '0', '12,345,678,901,234,567.25', '', '', '']);
    // Погрешность сложения — не знаки количества.
    expect(quantityText(0.1 + 0.2)).toBe('0.3');
    expect(correction('3', 1200)).toBe('1,200');
    expect(describeChange(record('L1', { change_type: 'Increase', prior_quantity: 1200, prior_price: 900 }), 'JPY')).toBe('Increase, was 1,200 × 900');
    expect(amount('12345678901234567.25', 'EUR')).toBe('12,345,678,901,234,567.25');
    setTexts({ code: 'uk', locale: null, direction: 'ltr', texts: {} });
    expect(quantityText('1200.50')).toBe((1200.5).toLocaleString('uk'));
    setTexts({ code: 'en', locale: null, direction: 'ltr', texts: {} });
  });

  it('writes money the way the record page does, with the decimals of the currency', async () => {
    expect([money(1234, 'JPY'), money(1234.5, 'JPY'), money(1.5, 'Points')]).toEqual(['1,234 JPY', '1,234.5 JPY', '1.50 Points']);
    const field = { type: 'decimal', scale: 2 } as FieldMeta;
    for (const code of ['uk', 'da', 'tr', 'en']) {
      setTexts({ code, locale: null, direction: 'ltr', texts: {} });
      expect(amount(1234567.5, 'EUR')).toBe(formatValue(field, 1234567.5));
    }
    // Английский — исходный язык: вид чисел у него — как в браузере, а не всегда американский.
    // Форматы запоминаются: у свежего модуля их ещё нет, что бы ни просили до этого теста.
    vi.resetModules();
    const fresh = await import('./quoteLines');
    const Format = Intl.NumberFormat;
    const made = vi.spyOn(Intl, 'NumberFormat').mockImplementation(function (...args) {
      return new Format(...args);
    });
    fresh.amount(1, 'EUR');
    expect(made).toHaveBeenLastCalledWith(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 6 });
    made.mockRestore();
  });

  it('keeps the same objects for what an answer has not changed', () => {
    const old = { lines: [{ id: 'L1', n: 1, attributes: { a: [1, 2] } }, { id: 'L2', n: 2 }], withdrawn: ['L1'], usage: null as unknown };
    const next = structuredClone(old);
    expect(withKept(old, next)).toBe(old);
    const changed = withKept(old, { ...next, lines: [{ id: 'L1', n: 3, attributes: { a: [1, 2] } }, { id: 'L2', n: 2 }], usage: {} });
    expect(changed).toEqual({ lines: [{ id: 'L1', n: 3, attributes: { a: [1, 2] } }, { id: 'L2', n: 2 }], withdrawn: ['L1'], usage: {} });
    expect([changed.lines[0]!.attributes === old.lines[0]!.attributes, changed.lines[1] === old.lines[1], changed.withdrawn === old.withdrawn]).toEqual([true, true, true]);
    // Короче, длиннее, другого вида, с пропавшим полем — уже не прежнее.
    expect(withKept([1, 2], [1])).toEqual([1]);
    expect(withKept<number[]>([1], [1, 2])).toEqual([1, 2]);
    expect(withKept<unknown>([], {})).toEqual({});
    expect(withKept<unknown>({ a: 1 }, { b: 1 })).toEqual({ b: 1 });
  });
});

describe('bundles', () => {
  const entry = (id: string, selling_model: string, billing_period: string | null) => ({ id, selling_model, billing_period, unit_price: 1 });
  const component = (id: string, more: object = {}) => ({
    id, group_id: null, name: id, product_id: null, quantity: 1, quantity_rule: 'Per bundle', is_quantity_editable: true, min_quantity: null,
    max_quantity: null, is_required: false, is_default: false, is_included: false, products: [], ...more,
  });
  const screen = { id: 'P2', name: 'Screen', entries: [entry('E2', 'Term', 'Year')], is_bundle: false };
  const offer = (more: object = {}) => ({ name: 'Station', groups: [], components: [component('C1', { products: [screen], is_default: true, ...more })] });
  const bundles = { P1: offer(), P2: offer() };
  const RIGHTS = { place: true, quantity: true };
  const answer = (lines: RecordData[], line_ids: string[]) => ({ quote: null, lines, pricing: {}, withdrawn: [], line_ids, bundles });
  const part = (id: string, parent: string, more: Partial<RecordData> = {}) =>
    record(id, { pricebook_entry_id: 'E2', product_id: 'P2', parent_line_id: parent, bundle_component_id: 'C1', component_quantity: 2, discount_percent: null, term: 1, ...more });
  let next = 0;
  const key = () => `auto-${(next += 1)}`;

  it('turns the components added by the server into lines of the new bundle', () => {
    next = 0;
    const drafts = [newLine('new-1', 'E1', 'Station'), newLine('new-2', 'E3', 'Desk')];
    const lines = [record('X1', { product_id: 'P1' }), part('X2', 'X1'), part('X3', 'X2'), record('X4')];
    const adopted = adoptComponents(drafts, answer(lines, ['X1', 'X4']), ['new-1', 'new-2'], RIGHTS, key)!;
    expect(adopted.drafts.map((d) => [d.key, d.parentKey, d.entryName, d.componentQuantity, d.listed])).toEqual([
      ['new-1', null, 'Station', '', true], ['auto-1', 'new-1', 'Screen', '2', true], ['auto-2', 'auto-1', 'Screen', '2', false], ['new-2', null, 'Desk', '', false],
    ]);
    expect(calculatedLines(adopted.answer, adopted.keys).get('auto-2')?.id).toBe('X3');
    // Второй раз добавлять нечего.
    expect(adoptComponents(adopted.drafts, adopted.answer, adopted.keys, RIGHTS, key)).toBeNull();
    // Срока и дат в запросе нет: они от бандла. Убранный компонент сервер назад не вернёт.
    expect(linesRequest(adopted.drafts, [], false)?.body.lines).toEqual([
      { key: 'new-1', defaults: false, pricebook_entry_id: 'E1', quantity: '1' },
      { key: 'auto-1', defaults: false, parent: 'new-1', bundle_component_id: 'C1', pricebook_entry_id: 'E2', component_quantity: '2' },
      { parent: 'auto-1', bundle_component_id: 'C1', pricebook_entry_id: 'E2', component_quantity: '2' },
      { pricebook_entry_id: 'E3', quantity: '1' },
    ]);
    expect(linesRequest(withoutLine(adopted.drafts, 'auto-1'), [], false)?.body.lines?.[0]).toEqual({ defaults: false, pricebook_entry_id: 'E1', quantity: '1' });
  });

  it('leaves alone what somebody else added to a saved bundle', () => {
    const drafts = [lineDraft(record('L1'), names)];
    expect(adoptComponents(drafts, answer([record('L1', { product_id: 'P1' }), part('X2', 'L1')], ['L1']), ['L1'], RIGHTS, key)).toBeNull();
  });

  it('leaves on the server what the user may not name or a trigger has added', () => {
    const drafts = [newLine('new-1', 'E1', 'Station')];
    const top = record('X1', { product_id: 'P1' });
    const adopt = (lines: RecordData[], own: object, rights = RIGHTS, from: readonly LineDraft[] = drafts) =>
      adoptComponents(from, { ...answer([top, ...lines], ['X1']), bundles: { P1: { ...offer(), ...own } } }, ['new-1'], rights, key);
    const two = [component('C1', { products: [screen], is_default: true }), component('C2', { products: [screen] })];
    // Нет прав на место в бандле, состав не виден, цена не видна, признаки закрыты.
    expect(adopt([part('X2', 'X1')], {}, { place: false, quantity: true })).toBeNull();
    expect(adoptComponents(drafts, { ...answer([top, part('X2', 'X1')], ['X1']), bundles: {} }, ['new-1'], RIGHTS, key)).toBeNull();
    expect(adopt([part('X2', 'X1', { pricebook_entry_id: 'E9' })], {})).toBeNull();
    expect(adopt([part('X2', 'X1')], offer({ is_default: null }))).toBeNull();
    expect(unlistedParts(answer([top, part('X2', 'X1')], ['X1']), ['new-1'], drafts)).toEqual(new Map([['X1', 1]]));
    // К выбранному здесь сервер добавит и то, чего не показать.
    const chosen: LineDraft = { ...newLine('new-2', 'E9', 'Screen'), parentKey: 'new-1', componentId: 'C9' };
    expect(linesRequest([...drafts, chosen], [], false)?.body.lines?.map((line) => [line.key, line.parent, line.defaults])).toEqual([
      ['new-1', undefined, true], [undefined, 'new-1', undefined],
    ]);
    // Триггер кладёт C2 и вторую C1 при каждом предпросмотре: берётся одна C1, и второй раз брать нечего.
    const lines = [part('X2', 'X1'), part('X3', 'X1'), part('X4', 'X1', { bundle_component_id: 'C2' })];
    const adopted = adopt(lines, { components: two })!;
    expect(adopted.drafts.map((d) => d.componentId)).toEqual([null, 'C1']);
    expect(adopt(lines, { components: two }, RIGHTS, adopted.drafts)).toBeNull();
    // Количество закрыто: его поставит сервер.
    const blind = adopt([part('X2', 'X1')], {}, { place: true, quantity: false })!.drafts[1]!;
    expect([blind.componentQuantity, draftError(blind)]).toEqual(['', null]);
    expect(linesRequest([drafts[0]!, blind], [], false)?.body.lines?.[1]).not.toHaveProperty('component_quantity');
  });

  it('sends the quantity of a component and checks that one', () => {
    const loaded = [lineDraft(record('L1'), names), lineDraft(part('L2', 'L1'), names)];
    const changed = { ...loaded[1]!, componentQuantity: '3', quantity: 'x' };
    expect(linesRequest([loaded[0]!, changed], loaded, false)?.body.lines).toEqual([{ id: 'L2', component_quantity: '3' }]);
    expect([draftError(changed), draftError({ ...changed, componentQuantity: '0' }) === null, draftError({ ...changed, componentQuantity: '0', amendment: true })]).toEqual([null, false, null]);
    expect(linesRequest(withoutLine(loaded, 'L1'), loaded, false)?.body.delete).toEqual(['L1', 'L2']);
  });

  it('keeps a bundle together when the lines changed on the server', () => {
    const at = (id: string, fields: Partial<LineDraft> = {}): LineDraft => ({ ...newLine(id, 'E1', 'Station'), id, term: '1', ...fields });
    const own = (k: string, parentKey: string, fields: Partial<LineDraft> = {}): LineDraft => ({ ...newLine(k, 'E2', 'Screen'), parentKey, componentId: 'C1', componentQuantity: '2', ...fields });
    const loaded = [at('L1'), at('L2'), { ...own('L3', 'L2'), id: 'L3' }];
    const drafts = [at('L1'), own('new-1', 'L1'), at('L2'), { ...own('L3', 'L2'), id: 'L3', componentQuantity: '4' }, own('new-2', 'L2'), newLine('new-3', 'E1', 'Station'), own('new-4', 'new-3'), own('new-5', 'new-3', { componentQuantity: '9' })];
    // L1 удалили; новый бандл дошёл с прошлым Save, а последний его компонент — нет.
    const fresh = [at('L2'), { ...own('L3', 'L2'), id: 'L3', quantity: '6' }, at('L7'), { ...own('L8', 'L7'), id: 'L8' }];
    const { drafts: next, lost } = rebase(drafts, loaded, fresh, true);
    expect(next.map((l) => [l.key, l.parentKey, l.componentQuantity])).toEqual([['L2', null, ''], ['L3', 'L2', '4'], ['new-2', 'L2', '2'], ['L7', null, ''], ['L8', 'L7', '2'], ['new-5', 'L7', '9']]);
    expect(lost).toEqual(['Screen']);
  });

  it('takes the price the server would take', () => {
    const bundle = record('L1', { selling_model: 'Term', billing_period: 'Year' });
    const [year, month, once, ever] = [entry('y', 'Term', 'Year'), entry('m', 'Term', 'Month'), entry('o', 'One-time', null), entry('e', 'Evergreen', 'Month')];
    expect([[ever, once, month, year], [ever, once, month], [ever, once], [ever], []].map((list) => preferredEntry(list, bundle)?.id)).toEqual(['y', 'm', 'o', 'e', undefined]);
  });
});
