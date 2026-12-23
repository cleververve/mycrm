import { Fragment, useEffect, useMemo, useRef, useState } from 'react';
import { Link, useBlocker, useParams } from 'react-router-dom';

import { api, ApiError, type ObjectDescribe, type PriceStep, type QuoteCalculation, type RecordData, type RuleMessage } from '../api';
import { AttributeInput } from '../components/AttributeInput';
import { BundleOptions } from '../components/BundleOptions';
import { ErrorBanner } from '../components/ErrorBanner';
import { LookupInput } from '../components/LookupInput';
import { useAsync, useDebounced, useUnloadWarning } from '../hooks';
import { attributeText, sameAttribute } from '../lib/attributes';
import { describeFor } from '../lib/fields';
import {
  QUOTE_LINE_OBJECT,
  QUOTE_OBJECT,
  adoptComponents,
  askedLine,
  calculatedLines,
  correction,
  describeChange,
  draftError,
  entryFilter,
  isEdited,
  isTemporary,
  isUncertain,
  lineDrafts,
  linesRequest,
  inTreeOrder,
  money,
  newComponent,
  newLine,
  productNames,
  rebase,
  ruleLines,
  seenLines,
  derivedHint,
  surprising,
  unlistedParts,
  withoutLine,
  type DiscountKind,
  type LineDraft,
  type TermKind,
} from '../lib/quoteLines';

interface Loaded {
  quote: RecordData;
  answer: QuoteCalculation;
  drafts: LineDraft[];
  describe: ObjectDescribe;
}

async function load(id: string, signal?: AbortSignal): Promise<Loaded> {
  const [quote, answer, describe] = await Promise.all([
    api.getRecord(QUOTE_OBJECT, id, signal),
    api.quoteLines(id, signal),
    api.describe(QUOTE_LINE_OBJECT, signal),
  ]);
  const entries = [...new Set(answer.lines.map((line) => String(line.pricebook_entry_id)))];
  const names = entries.length > 0 ? await api.names(entries, signal) : {};
  return { quote, answer, describe, drafts: lineDrafts(answer, names) };
}

/** Строки квоты: правка таблицей с мгновенной ценой (маршрут `/o/quote/:id/lines`). */
export function QuoteLines() {
  const { id = '' } = useParams();
  const loaded = useAsync((signal) => load(id, signal), [id]);
  if (loaded.error) {
    return (
      <div className="page">
        <ErrorBanner error={loaded.error} />
        <Link to={`/o/${QUOTE_OBJECT}`}>Back to list</Link>
      </div>
    );
  }
  if (!loaded.data) return <p className="empty">Loading…</p>;
  return <Editor key={id} id={id} loaded={loaded.data} onSaved={loaded.setData} />;
}

const LEVELS = { error: 'field-error', warning: 'warning', info: 'hint' } as const;

/** Сообщения правил состава; `onAdd` — исполнить подсказку. `busy` — ответ ещё не о том, что на экране, и она могла устареть. */
function RuleMessages({ messages, busy, onAdd }: { messages: RuleMessage[]; busy: boolean; onAdd: (message: RuleMessage) => (() => void) | null }) {
  if (messages.length === 0) return null;
  return (
    <ul className="rule-messages">
      {messages.map((message, index) => {
        const add = onAdd(message);
        return (
          <li key={index} className={LEVELS[message.level]}>
            {message.text}
            {add && (
              <button type="button" disabled={busy} aria-label={`Add: ${message.text}`} onClick={add}>
                Add
              </button>
            )}
          </li>
        );
      })}
    </ul>
  );
}

/** Ответ сервера на правки: посчитанные строки либо отказ. */
interface Preview {
  /** Запрос, на который он отвечает. */
  request: string;
  answer: QuoteCalculation | null;
  keys: string[];
  error: Error | null;
  /** Последний удачный ответ: при отказе на экране остаётся он — с полями строк, которых в базе ещё нет. */
  shown: { answer: QuoteCalculation; keys: string[] } | null;
}

const failure = (error: unknown): Error => (error instanceof Error ? error : new Error(String(error)));

function Editor({ id, loaded, onSaved }: { id: string; loaded: Loaded; onSaved: (loaded: Loaded) => void }) {
  const { quote, describe } = loaded;
  const [drafts, setDrafts] = useState(loaded.drafts);
  const [reprice, setReprice] = useState(false);
  const [preview, setPreview] = useState<Preview | null>(null);
  const [explained, setExplained] = useState<string | null>(null);
  /** Бандл, чей состав открыт для выбора. */
  const [configured, setConfigured] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [status, setStatus] = useState('');
  /** Номер попытки предпросмотра: «Try again» повторяет его с теми же правками. */
  const [attempt, setAttempt] = useState(0);
  const created = useRef(0);
  /** Ответ на прошлый Save не дошёл: правки могли и сохраниться. */
  const [uncertain, setUncertain] = useState(false);
  /** Куда перейти фокусу после удаления строки: её кнопки больше нет. */
  const nextFocus = useRef<string | null>(null);

  // Строки доступны вместе с квотой, но у роли могут быть не все права на сам объект строк.
  // Принятая квота уже завела подписки: её строки закрыты навсегда.
  const accepted = quote.accepted_date !== null && quote.accepted_date !== undefined;
  const open = quote._access?.edit === true && !accepted;
  const waiting = quote.approval_status === 'Pending';
  const canEdit = open && describe.permissions.edit;
  const canAdd = open && describe.permissions.create;
  const canRemove = open && describe.permissions.delete;
  const fields = useMemo(() => describeFor(describe, 'edit').fields, [describe]);
  const writable = (name: string, line: LineDraft) => (line.id === null ? canAdd : canEdit) && fields.some((f) => f.name === name && !f.read_only);
  const readable = (name: string) => fields.some((f) => f.name === name);
  const settable = (name: string) => fields.some((f) => f.name === name && !f.read_only);
  const rights = { place: canAdd && settable('parent_line_id') && settable('bundle_component_id'), quantity: settable('component_quantity') };

  const request = useMemo(() => linesRequest(drafts, loaded.drafts, reprice), [drafts, loaded.drafts, reprice]);
  const dirty = request !== null;
  const wrong = drafts
    .filter((draft) => isEdited(draft, loaded.drafts))
    .map((draft) => ({ key: draft.key, message: draftError(draft, readable('start_date'), readable('component_quantity')) })).find((d) => d.message !== null);
  // Негодную строку не посылаем: сервер отказал бы всей квоте словами базы.
  const requestText = wrong ? 'null' : JSON.stringify(request);
  const settled = useDebounced(requestText, 300);
  // Отменённую правку могут тут же повторить слово в слово: тогда предпросмотр нужен заново.
  const due = settled === requestText ? settled : 'null';

  /** Что на экране к приходу ответа: пока он шёл, могли править дальше. */
  const latest = useRef({ drafts, requestText, rights });
  useEffect(() => {
    latest.current = { drafts, requestText, rights };
  });
  const nextKey = () => {
    created.current += 1;
    return `new-${created.current}`;
  };

  // Каждая правка считается на сервере тем же кодом, что и сохранение.
  useEffect(() => {
    if (due === 'null') return;
    const { body, keys } = JSON.parse(due) as NonNullable<typeof request>;
    const controller = new AbortController();
    api.calculateQuote(id, { ...body, preview: true }, controller.signal).then(
      (answer) => {
        if (controller.signal.aborted) return;
        const now = latest.current;
        const adopted = adoptComponents(now.drafts, answer, keys, now.rights, nextKey);
        if (!adopted) {
          setPreview({ request: due, answer, keys, error: null, shown: { answer, keys } });
          return;
        }
        // Тот же состав, только названный построчно: посчитанное верно и для него.
        const same = now.requestText === due ? JSON.stringify(linesRequest(adopted.drafts, loaded.drafts, reprice)) : due;
        setDrafts(adopted.drafts);
        setPreview({ request: same, answer: adopted.answer, keys: adopted.keys, error: null, shown: adopted });
      },
      (error: unknown) => {
        if (controller.signal.aborted) return;
        setPreview((last) => ({ request: due, answer: null, keys, error: failure(error), shown: last?.shown ?? null }));
      },
    );
    return () => controller.abort();
  }, [id, due, attempt]);

  useUnloadWarning(dirty);
  const blocker = useBlocker(dirty);

  /** Ответ на то, что сейчас на экране; прежние цены до него показываются приглушёнными. */
  const current = preview?.request === requestText ? preview : null;
  const answer = dirty ? (preview?.shown?.answer ?? loaded.answer) : loaded.answer;
  const stale = dirty && current?.answer == null;
  const calculated = useMemo(() => calculatedLines(answer, preview?.shown?.keys ?? []), [answer, preview]);
  const unlisted = useMemo(() => (dirty ? unlistedParts(answer, preview?.shown?.keys ?? [], drafts) : new Map<string, number>()), [dirty, answer, preview, drafts]);
  const rules = answer.rules;
  /** Что правила добавят при сохранении: на экране этих строк ещё нет. */
  const coming = useMemo(
    () => (dirty ? ruleLines(answer, preview?.shown?.keys ?? [], drafts, new Set(loaded.answer.lines.map((l) => l.id))) : new Map<string | null, RecordData[]>()),
    [dirty, answer, preview, drafts, loaded.answer],
  );
  /** Имена продуктов, которых среди загруженных строк не было. */
  const [entryNames, setEntryNames] = useState<ReadonlyMap<string, string>>(new Map());
  /** Компонент назван продуктом, как и строки на экране. */
  const offered = useMemo(() => productNames(answer), [answer]);
  const unnamed = JSON.stringify(
    [...new Set([
      ...[...coming.values()].flat().map((line) => String(line.pricebook_entry_id)),
      ...(rules?.messages ?? []).flatMap((m) => (m.add ? [m.add.pricebook_entry_id] : [])),
    ])].filter((entry) => !entryNames.has(entry)).sort(),
  );
  useEffect(() => {
    if (unnamed === '[]') return;
    const controller = new AbortController();
    const asked = JSON.parse(unnamed) as string[];
    api.names(asked, controller.signal).then(
      (names) => {
        if (controller.signal.aborted) return;
        // Чего пользователь не видит, остаётся без имени: иначе за ним ходили бы без конца.
        setEntryNames((now) => new Map([...now, ...asked.map((entry) => [entry, names[entry]?.name ?? 'Hidden product'] as const)]));
      },
      () => {},
    );
    return () => controller.abort();
    // Сорвавшийся запрос повторит следующий ответ.
  }, [unnamed, answer]);
  const before = useMemo(() => new Map(loaded.answer.lines.map((line) => [line.id, line])), [loaded.answer]);
  const refused = dirty ? (current?.error ?? null) : null;
  const error = wrong ? new Error(wrong.message ?? '') : refused;
  const temporary = refused !== null && isTemporary(refused);
  const errorKey = wrong ? wrong.key : error instanceof ApiError && error.line !== null ? current?.keys[error.line] : undefined;

  const change = (key: string, patch: Partial<LineDraft>) => {
    setStatus('');
    setDrafts((list) => list.map((line) => (line.key === key ? { ...line, ...patch } : line)));
  };
  const remove = (key: string) => {
    setStatus('');
    const next = withoutLine(drafts, key);
    const at = drafts.findIndex((line) => line.key === key);
    // У обязательного компонента своей кнопки нет.
    const buttons = [...next.slice(at), ...next.slice(0, at).reverse()].map((line) => `remove-${line.key}`);
    nextFocus.current = buttons.find((button) => document.getElementById(button) !== null) ?? 'add-line';
    setDrafts((list) => withoutLine(list, key));
  };
  const add = (entryId: string, name: string) => {
    if (entryId === '' || saving) return;
    setStatus('');
    const line = newLine(nextKey(), entryId, name);
    setDrafts((list) => [...list, line]);
  };
  /** Ключ строки на экране по её Id в ответе. */
  const keyOf = (line: string | null): string | undefined => {
    if (line === null || drafts.some((draft) => draft.key === line)) return line ?? undefined;
    return preview?.shown?.keys[(answer.line_ids ?? []).indexOf(line)];
  };
  const fulfil = ({ add: asked }: RuleMessage): (() => void) | null => {
    const name = asked && ((asked.parent !== null && offered.get(asked.product_id)) || entryNames.get(asked.pricebook_entry_id));
    if (!asked || !name || !canAdd) return null;
    if (askedLine(asked, name, '', keyOf(asked.parent), rights) === null) return null;
    return () => {
      const line = askedLine(asked, name, nextKey(), keyOf(asked.parent), rights);
      if (!line) return;
      setStatus('');
      // Кнопки сейчас не станет.
      nextFocus.current = `remove-${line.key}`;
      setDrafts((list) => inTreeOrder([...list, line]));
    };
  };
  /** Убрать компоненты: купленный — нулём, иначе подписка осталась бы как есть. */
  const drop = (list: LineDraft[], parts: readonly LineDraft[]) =>
    parts.reduce((rest, part) => (part.amendment ? rest.map((line) => (line.key === part.key ? { ...line, componentQuantity: '0' } : line)) : withoutLine(rest, part.key)), list);
  useEffect(() => {
    if (nextFocus.current === null) return;
    document.getElementById(nextFocus.current)?.focus();
    nextFocus.current = null;
  }, [drafts]);
  const adopt = (fresh: Loaded, message: string) => {
    setUncertain(false);
    onSaved(fresh);
    setDrafts(fresh.drafts);
    setReprice(false);
    setPreview(null);
    setStatus(message);
  };
  const reset = async () => {
    if (uncertain) {
      // Прошлый Save мог дойти: прежние строки, возможно, уже неправда.
      setSaving(true);
      try {
        adopt(await load(id), 'The lines were read from the server again.');
      } catch (e) {
        setStatus(`The lines could not be read: ${failure(e).message}. Try Cancel again.`);
      } finally {
        setSaving(false);
      }
      return;
    }
    setDrafts(loaded.drafts);
    setReprice(false);
    setPreview(null);
  };

  const save = async () => {
    if (!request || saving) return;
    setSaving(true);
    setStatus('');
    try {
      await api.calculateQuote(id, { ...request.body, seen: seenLines(loaded.answer) });
    } catch (e) {
      let error = failure(e);
      if (isUncertain(error)) setUncertain(true);
      if (error instanceof ApiError && error.code === 'lines_changed') {
        try {
          const fresh = await load(id);
          const next = rebase(drafts, loaded.drafts, fresh.drafts, uncertain, calculated);
          const done = linesRequest(next.drafts, fresh.drafts, reprice) === null;
          setUncertain(false);
          onSaved(fresh);
          setDrafts(next.drafts);
          setPreview(null);
          setStatus(
            next.lost.length > 0
              ? `Deleted on the server together with your changes: ${next.lost.join(', ')}. Check the lines${done ? '' : ' and save the rest'}.`
              : !done
                ? 'The lines have changed on the server. Your changes are still here: check them and save again.'
                : uncertain
                  ? 'Saved'
                  : 'The lines have changed on the server and already match your changes.',
          );
          setSaving(false);
          return;
        } catch (failed) {
          error = failure(failed);
        }
      }
      setPreview({ request: requestText, answer: current?.answer ?? null, keys: request.keys, error, shown: preview?.shown ?? null });
      setSaving(false);
      return;
    }
    try {
      adopt(await load(id), 'Saved');
    } catch (e) {
      // Сохранено, но не перечиталось: повторный Save добавил бы строки ещё раз.
      setDrafts(loaded.drafts);
      setReprice(false);
      setStatus(`Saved, but the page could not be refreshed: ${failure(e).message}. Reload it.`);
    } finally {
      setSaving(false);
    }
  };

  const byKey = useMemo(() => new Map(drafts.map((line) => [line.key, line])), [drafts]);
  const partsOf = useMemo(() => {
    const parts = new Map<string, LineDraft[]>();
    for (const line of drafts) if (line.parentKey !== null) parts.set(line.parentKey, [...(parts.get(line.parentKey) ?? []), line]);
    return parts;
  }, [drafts]);
  const offerOf = (key: string) => answer.bundles?.[String(calculated.get(key)?.product_id)];

  const currency = answer.quote?.currency;
  const showStart = readable('start_date');
  const showTerm = readable('term') || readable('end_date');
  // Пока себестоимости нет ни у одной строки, показывать нечего.
  const showMargin = readable('margin') && answer.lines.some((line) => line.margin != null);
  const showDiscount = readable('discount_percent') || readable('discount_amount');
  const columns = 4 + Number(showStart) + Number(showTerm) + Number(readable('list_price')) + Number(showDiscount) + Number(readable('unit_price')) + Number(showMargin);

  /** Закрытой роли маржи в ответе нет вовсе: это не «себестоимость неизвестна». */
  const marginCell = (record: RecordData | null | undefined, className = 'number') => (
    <td className={className}>
      {record?.margin == null ? record?.margin === null && <span className="hint">Cost unknown</span> : money(record.margin)}
      {record?.margin_percent != null && <div className="hint">{`${Number(record.margin_percent)}%`}</div>}
    </td>
  );

  /** Строка правила, которой в базе ещё нет: править её можно после сохранения. */
  const comingRow = (line: RecordData) => (
    <tr key={line.id} className={stale ? 'stale' : undefined}>
      <td style={line.parent_line_id == null ? undefined : { paddingLeft: 28 }}>
        {(line.parent_line_id != null && offered.get(String(line.product_id))) || (entryNames.get(String(line.pricebook_entry_id)) ?? '…')}
        {rules?.added[line.id] !== undefined && <div className="hint">Added by the rule “{rules.added[line.id]}” when you save</div>}
        {line.bundle_error != null && <div className="warning">{String(line.bundle_error)}</div>}
        {line.configuration_error != null && <div className="warning">{String(line.configuration_error)}</div>}
        {line.price_error != null && <div className="warning">{String(line.price_error)}</div>}
        <RuleMessages messages={(rules?.messages ?? []).filter((m) => m.line_id === line.id)} busy={saving || stale} onAdd={fulfil} />
      </td>
      <td>{String(Number(line.quantity))}</td>
      {showStart && <td>{String(line.start_date ?? '')}</td>}
      {showTerm && <td className="nowrap">{line.selling_model === 'Term' && (line.end_date ? `until ${String(line.end_date)}` : line.term != null && `${String(line.term)} × ${String(line.billing_period)}`)}</td>}
      {readable('list_price') && <td className="number">{money(line.list_price)}{derivedHint(line) !== '' && <div className="hint">{derivedHint(line)}</div>}</td>}
      {showDiscount && <td />}
      {readable('unit_price') && <td className="number">{money(line.unit_price)}</td>}
      <td className="number">{money(line.total_price)}</td>
      {showMargin && marginCell(line)}
      <td />
    </tr>
  );

  return (
    <div className="page quote-lines">
      <header className="page-header">
        <div className="titles">
          <Link className="crumb" to={`/o/${QUOTE_OBJECT}/${id}`}>
            Quote {quote.name}
          </Link>
          <h1>Quote lines</h1>
        </div>
        {(canEdit || canAdd || canRemove) && (
          <div className="actions">
            {canEdit && (
              <button type="button" disabled={saving || reprice || loaded.drafts.length === 0} onClick={() => setReprice(true)}>
                Update prices
              </button>
            )}
            <button type="button" disabled={saving || !(dirty || uncertain)} onClick={reset}>
              Cancel
            </button>
            <button type="button" className="primary" disabled={saving || !dirty || (error !== null && !temporary)} onClick={save}>
              {saving ? 'Saving…' : 'Save'}
            </button>
          </div>
        )}
      </header>

      {blocker.state === 'blocked' && (
        <div className="card leave-question" role="alertdialog" aria-label="Unsaved changes">
          <span>Leave without saving the changes?</span>
          <button type="button" className="danger" onClick={() => blocker.proceed()}>
            Leave
          </button>
          <button type="button" autoFocus onClick={() => blocker.reset()}>
            Keep editing
          </button>
        </div>
      )}
      {errorKey === undefined && <ErrorBanner error={error} />}
      {temporary && (
        <div>
          <button type="button" className="button" disabled={saving} onClick={() => setAttempt((n) => n + 1)}>
            Try again
          </button>
        </div>
      )}
      <p className="hint" role="status">
        {status ||
          (uncertain && !dirty ? 'The last Save may have reached the server. Cancel reads the lines again.' : '') ||
          (reprice ? 'Prices are taken from the price book again. Save to keep them.' : '') ||
          (waiting ? 'This quote is waiting for approval: its lines cannot change until the approval is finished or recalled.' : '') ||
          (accepted ? 'This quote is accepted: its lines cannot change. Make a new quote instead.' : '')}
      </p>

      <RuleMessages messages={(rules?.messages ?? []).filter((m) => m.line_id === null)} busy={saving || stale} onAdd={fulfil} />

      <section className="card">
        <table className="plain">
          <thead>
            <tr>
              <th>Product</th>
              <th>Quantity</th>
              {showStart && <th>First day</th>}
              {showTerm && <th>Term</th>}
              {readable('list_price') && <th className="number">List price</th>}
              {showDiscount && <th>Discount</th>}
              {readable('unit_price') && <th className="number">Net price</th>}
              <th className="number">Total</th>
              {showMargin && <th className="number">Margin</th>}
              <th aria-label="Actions" />
            </tr>
          </thead>
          <tbody>
            {drafts.length === 0 && (
              <tr>
                <td colSpan={columns} className="hint">
                  No lines yet. Add a product below.
                </td>
              </tr>
            )}
            {drafts.map((draft) => {
              const line = calculated.get(draft.key);
              const old = before.get(draft.key);
              const steps: PriceStep[] | undefined = line && answer.pricing[line.id];
              const changedPrice = old !== undefined && line !== undefined && old.list_price !== line.list_price;
              const invalid = errorKey === draft.key;
              const own = `${String(line?.product_id)}:${String(line?.bundle_component_id)}`;
              const attributes = ((line && (answer.classes?.[own] ?? answer.classes?.[String(line.product_id)])) ?? []).filter(
                (a) => !(line && rules?.hidden[line.id]?.includes(a.code)),
              );
              const choices = (line && rules?.choices[line.id]) ?? {};
              const removed = !stale && dirty && line === undefined;
              const parent = draft.parentKey === null ? undefined : byKey.get(draft.parentKey);
              const bundle = parent && calculated.get(parent.key);
              const component = parent && offerOf(parent.key)?.components.find((c) => c.id === draft.componentId);
              // Даты компонента той же модели продажи — от бандла.
              const follows = parent !== undefined && (line === undefined || line.selling_model === bundle?.selling_model);
              const offer = offerOf(draft.key);
              let level = 0;
              for (let up = parent; up; up = up.parentKey === null ? undefined : byKey.get(up.parentKey)) level += 1;
              const indent = level > 0 ? { paddingLeft: 8 + level * 20 } : undefined;
              const required = component?.is_required === true && component.product_id !== null;
              const saved = (line?.attributes ?? {}) as Record<string, unknown>;
              const errorId = `error-${draft.key}`;
              const day = (name: 'start' | 'end', field: string, label: string) => (
                <input
                  type="date"
                  aria-label={`${label}, ${draft.entryName}`}
                  aria-invalid={invalid && error instanceof ApiError && error.field === field}
                  aria-describedby={invalid ? errorId : undefined}
                  disabled={!writable(field, draft) || saving}
                  value={draft[name]}
                  onChange={(e) => change(draft.key, { [name]: e.target.value })}
                />
              );
              const input = (name: 'quantity' | 'term' | 'componentQuantity', label: string, field: string = name) => (
                <input
                  type="text"
                  inputMode="decimal"
                  aria-label={`${label}, ${draft.entryName}`}
                  aria-invalid={invalid && error instanceof ApiError && error.field === field}
                  aria-describedby={invalid ? errorId : undefined}
                  disabled={!writable(field, draft) || saving}
                  value={draft[name]}
                  onChange={(e) => change(draft.key, { [name]: e.target.value })}
                />
              );
              return (
                <Fragment key={draft.key}>
                  <tr className={stale ? 'stale' : undefined}>
                    <td style={indent}>
                      {draft.entryName}
                      {line?.is_included === true && <div className="hint">Included in the bundle price</div>}
                      {offer && open && (
                        <div>
                          <button type="button" className="link" aria-expanded={configured === draft.key} aria-label={`Configure ${draft.entryName}`}
                            onClick={() => setConfigured(configured === draft.key ? null : draft.key)}
                          >
                            Configure
                          </button>
                        </div>
                      )}
                      {line && unlisted.has(line.id) && (
                        <div className="hint">Comes with {unlisted.get(line.id)} more, shown after saving</div>
                      )}
                      {line?.bundle_error != null && <div className="warning">{String(line.bundle_error)}</div>}
                      {line?.price_error != null && <div className="warning">{String(line.price_error)}</div>}
                      {line && rules?.added[line.id] !== undefined && <div className="hint">Added by the rule “{rules.added[line.id]}”</div>}
                      {removed && (
                        <div className="warning">{draft.id === null ? 'A rule removes this line' : 'No longer in the quote: removed by a rule or by another user'}</div>
                      )}
                      {line && <RuleMessages messages={(rules?.messages ?? []).filter((m) => m.line_id === line.id)} busy={saving || stale} onAdd={fulfil} />}
                      {describeChange(line) !== '' && <div className="hint">{describeChange(line)}</div>}
                      {line && answer.withdrawn.includes(line.id) && <div className="hint">No longer sold at this price</div>}
                      {invalid && (
                        <div className="field-error" id={errorId} role="alert">
                          {error?.message}
                        </div>
                      )}
                    </td>
                    <td>
                      {parent === undefined ? (
                        <>
                          {input('quantity', 'Quantity')}
                          {!stale && correction(draft.quantity, line?.quantity) && <div className="hint">will be {correction(draft.quantity, line?.quantity)}</div>}
                        </>
                      ) : (
                        <>
                          {/* Отказаться можно и от купленного компонента с твёрдым количеством. */}
                          {draft.amendment || component?.is_quantity_editable === true
                            ? input('componentQuantity', 'Quantity', 'component_quantity')
                            : (draft.componentQuantity || line?.component_quantity) != null && String(Number(draft.componentQuantity || line?.component_quantity))}
                          {!stale && correction(draft.componentQuantity, line?.component_quantity) && (
                            <div className="hint">will be {correction(draft.componentQuantity, line?.component_quantity)}</div>
                          )}
                          <div className="hint">
                            {line?.quantity_rule === 'Per order' ? 'per order' : line && `× ${String(Number(bundle?.quantity ?? 0))} = ${String(Number(line.quantity))}`}
                          </div>
                        </>
                      )}
                    </td>
                    {showStart && <td>{line && line.selling_model !== 'One-time' && (follows ? String(line.start_date ?? '') : day('start', 'start_date', 'First day'))}</td>}
                    {showTerm && (
                      <td className="nowrap">
                        {line?.selling_model === 'Term' && draft.amendment && `until ${String(line.end_date ?? '')}`}
                        {line?.selling_model === 'Term' && !draft.amendment && follows &&
                          (line.end_date ? `until ${String(line.end_date)}` : line.term != null && `${String(line.term)} × ${String(line.billing_period)}`)}
                        {line?.selling_model === 'Term' && !draft.amendment && !follows && (
                          <span className="with-unit">
                            {draft.termKind === 'end' ? day('end', 'end_date', 'Last day') : input('term', 'Periods')}
                            {readable('term') && readable('end_date') && showStart ? (
                              <select
                                aria-label={`Term type, ${draft.entryName}`}
                                disabled={!writable('term', draft) || !writable('end_date', draft) || saving}
                                value={draft.termKind}
                                onChange={(e) => change(draft.key, { termKind: e.target.value as TermKind })}
                              >
                                <option value="periods">× {String(line.billing_period)}</option>
                                <option value="end">last day</option>
                              </select>
                            ) : (
                              draft.termKind === 'periods' && <span className="hint">× {String(line.billing_period)}</span>
                            )}
                          </span>
                        )}
                      </td>
                    )}
                    {readable('list_price') && (
                      <td className="number">
                        {money(line?.list_price)}
                        {derivedHint(line) !== '' && <div className="hint">{derivedHint(line)}</div>}
                        {changedPrice && <div className="hint">was {money(old.list_price)}</div>}
                      </td>
                    )}
                    {showDiscount && (
                      <td>
                        {/* Включённому в цену бандла скидывать не с чего. */}
                        {line?.is_included !== true && <span className="with-unit">
                          <input
                            type="text"
                            inputMode="decimal"
                            aria-label={`Discount, ${draft.entryName}`}
                            aria-describedby={invalid ? errorId : undefined}
                            disabled={!writable(`discount_${draft.discountKind}`, draft) || saving}
                            value={draft.discount}
                            onChange={(e) => change(draft.key, { discount: e.target.value })}
                          />
                          <select
                            aria-label={`Discount type, ${draft.entryName}`}
                            disabled={!writable('discount_percent', draft) || !writable('discount_amount', draft) || saving}
                            value={draft.discountKind}
                            onChange={(e) => change(draft.key, { discountKind: e.target.value as DiscountKind })}
                          >
                            <option value="percent">%</option>
                            <option value="amount">per unit</option>
                          </select>
                        </span>}
                      </td>
                    )}
                    {readable('unit_price') && (
                      <td className="number">
                        {steps && steps.length > 1 ? (
                          <button
                            type="button"
                            className="link"
                            aria-expanded={explained === draft.key}
                            aria-label={`${money(line?.unit_price)}, how it was calculated`}
                            onClick={() => setExplained(explained === draft.key ? null : draft.key)}
                          >
                            {money(line?.unit_price)}
                          </button>
                        ) : (
                          money(line?.unit_price)
                        )}
                        {/* Правило цены меняет и строки, которых не правили. */}
                        {old && line && old.unit_price !== line.unit_price && <div className="hint">was {money(old.unit_price)}</div>}
                      </td>
                    )}
                    <td className="number">
                      {money(line?.total_price)}
                      {surprising(line) && <div className="hint">The new price applies to every unit</div>}
                    </td>
                    {showMargin && marginCell(line)}
                    <td className="row-actions">
                      {(canRemove || draft.id === null) && !required && !(parent && draft.amendment) && (
                        <button type="button" id={`remove-${draft.key}`} disabled={saving} aria-label={`Remove ${draft.entryName}`} onClick={() => remove(draft.key)}>
                          ×
                        </button>
                      )}
                    </td>
                  </tr>
                  {configured === draft.key && offer && open && (
                    <tr className="line-attributes">
                      <td colSpan={columns} style={indent}>
                        <BundleOptions
                          id={`configure-${draft.key}`}
                          name={draft.entryName}
                          offer={offer}
                          bundle={line}
                          parts={partsOf.get(draft.key) ?? []}
                          canAdd={rights.place && !saving}
                          canRemove={canRemove && !saving}
                          canEdit={canEdit && !saving}
                          canCancel={canEdit && rights.quantity && !saving}
                          onAdd={(chosen, product, entry, instead) => {
                            setStatus('');
                            const bought = partsOf.get(draft.key)?.find((p) => p.amendment && p.componentId === chosen.id && p.productId === product.id);
                            const added = newComponent(nextKey(), draft.key, chosen, product, entry, rights);
                            setDrafts((list) => {
                              const rest = drop(list, instead);
                              if (!bought) return inTreeOrder([...rest, added]);
                              const before = loaded.drafts.find((l) => l.key === bought.key)?.componentQuantity ?? '1';
                              return rest.map((l) => (l.key === bought.key ? { ...l, componentQuantity: Number(before) === 0 ? added.componentQuantity : before } : l));
                            });
                          }}
                          onRemove={(parts) => {
                            setStatus('');
                            setDrafts((list) => drop(list, parts));
                          }}
                          onEntry={(part, entry) => change(part.key, { entryId: entry.id })}
                        />
                      </td>
                    </tr>
                  )}
                  {attributes.length > 0 && (
                    <tr className="line-attributes">
                      <td colSpan={columns} style={indent}>
                        <div className="attributes">
                          {attributes.map((a) => {
                            // Чего пользователь не касался, показано как посчитал сервер: умолчания новой строки.
                            const value = attributeText(draft.attributes[a.code] ?? saved[a.code]);
                            const wrongValue = invalid && error instanceof ApiError && error.field === `attr.${a.code}`;
                            return (
                              <div key={a.code} className="field">
                                <label htmlFor={`${draft.key}-${a.code}`}>
                                  {a.label}
                                  {a.required && <span className="required"> *</span>}
                                </label>
                                <AttributeInput
                                  id={`${draft.key}-${a.code}`}
                                  label={`${a.label}, ${draft.entryName}`}
                                  type={a.type}
                                  values={choices[a.code] ?? a.values}
                                  value={value}
                                  disabled={a.read_only || !writable('attributes', draft) || saving}
                                  invalid={wrongValue}
                                  describedBy={wrongValue ? errorId : line?.configuration_error ? `missing-${draft.key}` : undefined}
                                  onChange={(next) => change(draft.key, { attributes: { ...draft.attributes, [a.code]: next } })}
                                />
                                {/* Своё значение ставит правило. */}
                                {!stale && line && !sameAttribute(draft.attributes[a.code] ?? saved[a.code], saved[a.code]) && (
                                  <div className="hint">will be {attributeText(saved[a.code]) || 'empty'}</div>
                                )}
                              </div>
                            );
                          })}
                        </div>
                        {line?.configuration_error != null && (
                          <div className="warning" id={`missing-${draft.key}`}>
                            {String(line.configuration_error)}
                          </div>
                        )}
                      </td>
                    </tr>
                  )}
                  {explained === draft.key && steps && (
                    <tr className="explanation">
                      <td colSpan={columns}>
                        {steps[0]?.procedure && <div className="hint">By the price procedure “{steps[0].procedure}”</div>}
                        <ol>
                          {steps.map((step, index) => (
                            <li key={index}>
                              {step.label}: {step.before !== null && `${money(step.before)} → `}
                              {money(step.after)}
                              {step.base != null && ` (${step.percent}% of ${money(step.base)})`}
                            </li>
                          ))}
                        </ol>
                      </td>
                    </tr>
                  )}
                  {(coming.get(draft.key) ?? []).map(comingRow)}
                </Fragment>
              );
            })}
            {(coming.get(null) ?? []).map(comingRow)}
          </tbody>
          <tfoot>
            <tr className={stale ? 'stale' : undefined}>
              <th colSpan={columns - 2 - Number(showMargin)}>Total</th>
              <td className="number total">{answer.quote?.total === undefined ? '' : money(answer.quote.total ?? 0, currency)}</td>
              {showMargin && marginCell(answer.quote, 'number total')}
              <td />
            </tr>
          </tfoot>
        </table>
        {canAdd && (
          <fieldset className="field add-line" disabled={saving}>
            <label htmlFor="add-line">Add a product</label>
            <LookupInput
              id="add-line"
              object="pricebook_entry"
              value=""
              displayName={undefined}
              invalid={false}
              filter={entryFilter(String(quote.pricebook_id), rules?.unavailable)}
              onChange={add}
            />
          </fieldset>
        )}
      </section>
    </div>
  );
}
