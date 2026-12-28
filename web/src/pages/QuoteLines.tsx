import { Fragment, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Link, useBlocker, useParams } from 'react-router-dom';

import { api, ApiError, type BundleOffer, type ObjectDescribe, type QuoteCalculation, type RecordData, type RuleMessage } from '../api';
import { BundleOptions } from '../components/BundleOptions';
import { CutInput } from '../components/CutInput';
import { ErrorBanner } from '../components/ErrorBanner';
import { LookupInput } from '../components/LookupInput';
import { isCorrected, MarginCell, QuoteLineRow, type LineActions, type Sheet } from '../components/QuoteLineRow';
import { useAsync, useDebounced, useUnloadWarning } from '../hooks';
import { formatDate, describeFor } from '../lib/fields';
import { t } from '../lib/i18n';
import {
  QUOTE_GROUP_OBJECT,
  continued,
  cutChanges,
  cutDraft,
  cutError,
  groupChanges,
  groupDrafts,
  groupError,
  isGroupEdited,
  newGroup,
  rebaseCut,
  rebaseGroups,
  withoutGroup,
  type CutDraft,
  type GroupDraft,
} from '../lib/quoteGroups';
import {
  QUOTE_LINE_OBJECT,
  QUOTE_OBJECT,
  adoptComponents,
  amount,
  askedLine,
  calculatedLines,
  draftError,
  entryFilter,
  groupKeyOf,
  isEdited,
  isTemporary,
  lineDrafts,
  linesRequest,
  inTreeOrder,
  money,
  newComponent,
  newLine,
  productNames,
  quantityText,
  rebase,
  ruleLines,
  seenLines,
  derivedHint,
  termName,
  unlistedParts,
  withKept,
  withoutBadTerm,
  withoutLine,
  type LineDraft,
} from '../lib/quoteLines';
import { isUncertain } from '../lib/uncertain';

interface Loaded {
  quote: RecordData;
  answer: QuoteCalculation;
  drafts: LineDraft[];
  describe: ObjectDescribe;
  groups: GroupDraft[];
  cut: CutDraft;
  quoteDescribe: ObjectDescribe;
  /** `null` — группы роли закрыты. */
  groupDescribe: ObjectDescribe | null;
}

async function load(id: string, signal?: AbortSignal): Promise<Loaded> {
  const [quote, answer, describe, quoteDescribe, groupDescribe] = await Promise.all([
    api.getRecord(QUOTE_OBJECT, id, signal),
    api.quoteLines(id, signal),
    api.describe(QUOTE_LINE_OBJECT, signal),
    api.describe(QUOTE_OBJECT, signal),
    api.describe(QUOTE_GROUP_OBJECT, signal).catch((error: unknown) => {
      if (error instanceof ApiError && error.status === 403) return null;
      throw error;
    }),
  ]);
  const entries = [...new Set(answer.lines.map((line) => String(line.pricebook_entry_id)))];
  const names = entries.length > 0 ? await api.names(entries, signal) : {};
  return { quote, answer, describe, quoteDescribe, groupDescribe, drafts: lineDrafts(answer, names), groups: groupDrafts(answer), cut: cutDraft(quote) };
}

/** Строки квоты: правка таблицей с мгновенной ценой (маршрут `/o/quote/:id/lines`). */
export function QuoteLines() {
  const { id = '' } = useParams();
  const loaded = useAsync((signal) => load(id, signal), [id]);
  if (loaded.error) {
    return (
      <div className="page">
        <ErrorBanner error={loaded.error} />
        <Link to={`/o/${QUOTE_OBJECT}`}>{t('Back to list')}</Link>
      </div>
    );
  }
  if (!loaded.data) return <p className="empty">{t('Loading…')}</p>;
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
              <button type="button" disabled={busy} aria-label={t('Add: {text}', { text: message.text })} onClick={add}>
                {t('Add')}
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
  groupKeys: string[];
  error: Error | null;
  /** Последний удачный ответ: при отказе на экране остаётся он — с полями строк, которых в базе ещё нет. */
  shown: { answer: QuoteCalculation; keys: string[]; groupKeys: string[] } | null;
}

const failure = (error: unknown): Error => (error instanceof Error ? error : new Error(String(error)));

function Editor({ id, loaded, onSaved }: { id: string; loaded: Loaded; onSaved: (loaded: Loaded) => void }) {
  const { quote, describe, quoteDescribe, groupDescribe } = loaded;
  const [drafts, setDrafts] = useState(loaded.drafts);
  const [groups, setGroups] = useState(loaded.groups);
  const [cut, setCut] = useState(loaded.cut);
  /** Группа, в которую встанет добавляемый продукт. */
  const [target, setTarget] = useState('');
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
  /** Поля строки, открытые роли, и можно ли их менять. */
  const fields = useMemo(() => new Map(describeFor(describe, 'edit').fields.map((f) => [f.name, !f.read_only])), [describe]);
  const readable = (name: string) => fields.has(name);
  const settable = (name: string) => fields.get(name) === true;
  const rights = { place: canAdd && settable('parent_line_id') && settable('bundle_component_id'), quantity: settable('component_quantity') };

  const canGroup = open && canEdit && settable('quote_group_id');
  const groupRights = groupDescribe?.permissions;
  const groupSettable = (name: string) => groupDescribe?.fields.some((f) => f.name === name && !f.read_only) === true;
  const canCut = open && quoteDescribe.permissions.edit && !waiting;
  const cutFields = new Set(quoteDescribe.fields.filter((f) => canCut && !f.read_only).map((f) => f.name));
  const groupCutFields = (group: GroupDraft) =>
    new Set((groupDescribe?.fields ?? []).filter((f) => open && (group.id === null || groupRights?.edit === true) && !f.read_only).map((f) => f.name));

  /** Строки, какими их загрузили. */
  const originals = useMemo(() => new Map(loaded.drafts.map((line) => [line.key, line])), [loaded.drafts]);
  const datedGroups = useMemo(() => new Set(groups.filter((g) => g.start !== '').map((g) => g.key)), [groups]);
  /** Даты строке даёт её группа. */
  const isDated = (draft: LineDraft) => !draft.amendment && draft.groupKey !== null && datedGroups.has(draft.groupKey);
  /** Запрос с этими строками: остальное — как на экране. */
  const requestFor = (lines: LineDraft[]) =>
    linesRequest(lines.map((l) => (isDated(l) ? withoutBadTerm(l, originals.get(l.key)) : l)), loaded.drafts, reprice, {
      quote: cutChanges(cut, loaded.cut),
      groups: groups.filter((g) => isGroupEdited(g, loaded.groups)).map((g) => ({ key: g.key, id: g.id, values: groupChanges(g, loaded.groups.find((l) => l.key === g.key)) })),
      removedGroups: loaded.groups.filter((l) => !groups.some((g) => g.key === l.key)).map((l) => l.key),
    });
  // eslint-disable-next-line react-hooks/exhaustive-deps -- requestFor новая при каждой отрисовке; названо всё, что она читает
  const request = useMemo(() => requestFor(drafts), [drafts, groups, cut, loaded, reprice]);
  const dirty = request !== null;
  const wrongCut = Object.keys(cutChanges(cut, loaded.cut)).length > 0 ? cutError(cut) : null;
  const wrongGroup = groups
    .filter((group) => isGroupEdited(group, loaded.groups))
    .map((group) => ({ key: group.key, message: groupError(group) })).find((g) => g.message !== null);
  const wrong = drafts
    .filter((draft) => isEdited(draft, originals.get(draft.key)))
    .map((draft) => ({ key: draft.key, message: draftError(draft, readable('start_date'), readable('component_quantity'), isDated(draft)) })).find((d) => d.message !== null);
  // Негодную строку не посылаем: сервер отказал бы всей квоте словами базы.
  const requestText = wrong || wrongGroup || wrongCut !== null ? 'null' : JSON.stringify(request);
  const settled = useDebounced(requestText, 300);
  // Отменённую правку могут тут же повторить слово в слово: тогда предпросмотр нужен заново.
  const due = settled === requestText ? settled : 'null';

  /** Что на экране к приходу ответа: пока он шёл, могли править дальше. */
  const latest = useRef({ drafts, requestText, rights, requestFor, answer: loaded.answer });
  useEffect(() => {
    latest.current = { drafts, requestText, rights, requestFor, answer };
  });
  const nextKey = () => {
    created.current += 1;
    return `new-${created.current}`;
  };

  // Каждая правка считается на сервере тем же кодом, что и сохранение.
  useEffect(() => {
    if (due === 'null') return;
    const { body, keys, groupKeys } = JSON.parse(due) as NonNullable<typeof request>;
    const controller = new AbortController();
    api.calculateQuote(id, { ...body, preview: true }, controller.signal).then(
      (fresh) => {
        if (controller.signal.aborted) return;
        const now = latest.current;
        // Сам ответ — всегда новый: по нему повторяют сорвавшийся запрос названий.
        const answer = { ...withKept(now.answer, fresh) };
        const adopted = adoptComponents(now.drafts, answer, keys, now.rights, nextKey);
        if (!adopted) {
          setPreview({ request: due, answer, keys, groupKeys, error: null, shown: { answer, keys, groupKeys } });
          return;
        }
        // Тот же состав, только названный построчно: посчитанное верно и для него.
        const same = now.requestText === due ? JSON.stringify(now.requestFor(adopted.drafts)) : due;
        setDrafts(adopted.drafts);
        setPreview({ request: same, answer: adopted.answer, keys: adopted.keys, groupKeys, error: null, shown: { ...adopted, groupKeys } });
      },
      (error: unknown) => {
        if (controller.signal.aborted) return;
        setPreview((last) => ({ request: due, answer: null, keys, groupKeys, error: failure(error), shown: last?.shown ?? null }));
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
        setEntryNames((now) => new Map([...now, ...asked.map((entry) => [entry, names[entry]?.name ?? t('Hidden product')] as const)]));
      },
      () => {},
    );
    return () => controller.abort();
    // Сорвавшийся запрос повторит следующий ответ.
  }, [unnamed, answer]);
  const before = useMemo(() => new Map(loaded.answer.lines.map((line) => [line.id, line])), [loaded.answer]);
  const refused = dirty ? (current?.error ?? null) : null;
  const error = wrong || wrongGroup || wrongCut !== null ? new Error(wrong?.message ?? wrongGroup?.message ?? wrongCut ?? '') : refused;
  const temporary = refused !== null && isTemporary(refused);
  const errorKey = wrong ? wrong.key : error instanceof ApiError && error.line !== null ? current?.keys[error.line] : undefined;
  const errorGroup = wrong ? undefined : wrongGroup ? wrongGroup.key : error instanceof ApiError && error.group !== null ? current?.groupKeys[error.group] : undefined;
  const shownGroupKeys = dirty ? (preview?.shown?.groupKeys ?? []) : [];
  const groupKeyIn = (id: unknown) => groupKeyOf(answer, shownGroupKeys, id);
  /** Посчитанные группы по ключам экрана. */
  const calculatedGroups = new Map((answer.groups ?? []).map((group) => [groupKeyIn(group.id), group]));

  const change = useCallback((key: string, patch: Partial<LineDraft>) => {
    setStatus('');
    setDrafts((list) => list.map((line) => (line.key === key ? { ...line, ...patch } : line)));
  }, []);
  const remove = useCallback((key: string) => {
    setStatus('');
    const { drafts } = latest.current;
    const next = withoutLine(drafts, key);
    const at = drafts.findIndex((line) => line.key === key);
    // У обязательного компонента своей кнопки нет.
    const buttons = [...next.slice(at), ...next.slice(0, at).reverse()].map((line) => `remove-${line.key}`);
    nextFocus.current = buttons.find((button) => document.getElementById(button) !== null) ?? 'add-line';
    setDrafts((list) => withoutLine(list, key));
  }, []);
  const actions = useMemo<LineActions>(() => {
    const toggled = (key: string) => (now: string | null) => (now === key ? null : key);
    return {
      change,
      remove,
      regroup: (key, groupKey) => {
        setStatus('');
        setDrafts((list) => inTreeOrder(list.map((line) => (line.key === key ? { ...line, groupKey } : line))));
      },
      configure: (key) => setConfigured(toggled(key)),
      explain: (key) => setExplained(toggled(key)),
    };
  }, [change, remove]);
  const add = (entryId: string, name: string) => {
    if (entryId === '' || saving) return;
    setStatus('');
    const line = { ...newLine(nextKey(), entryId, name), groupKey: groups.some((g) => g.key === target) ? target : null };
    setDrafts((list) => [...list, line]);
  };
  const changeGroup = (key: string, patch: Partial<GroupDraft>) => {
    setStatus('');
    setGroups((list) => list.map((group) => (group.key === key ? { ...group, ...patch } : group)));
  };
  const addGroup = () => {
    setStatus('');
    const group = newGroup(nextKey(), groups);
    nextFocus.current = `group-${group.key}-name`;
    setGroups([...groups, group]);
    setTarget(group.key);
  };
  const removeGroup = (group: GroupDraft) => {
    setStatus('');
    nextFocus.current = 'add-group';
    setDrafts(withoutGroup(drafts, group.key));
    setGroups(groups.filter((g) => g.key !== group.key));
  };
  const continueGroup = (group: GroupDraft) => {
    setStatus('');
    const next = continued(group, drafts, nextKey, (key) => calculated.get(key), (draft) => {
      // Разовое второй раз не продают, а бессрочное идёт и дальше само.
      if (!['One-time', 'Evergreen'].includes(String(calculated.get(draft.key)?.selling_model))) return false;
      return draft.parentKey === null || offerOf(draft.parentKey)?.components.find((c) => c.id === draft.componentId)?.is_required !== true;
    });
    nextFocus.current = `group-${next.group.key}-name`;
    setDrafts([...drafts, ...next.lines]);
    setGroups([...groups, next.group]);
    setTarget(next.group.key);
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
      const made = askedLine(asked, name, nextKey(), keyOf(asked.parent), rights);
      if (!made) return;
      const line = { ...made, groupKey: asked.group == null ? null : groupKeyIn(asked.group) };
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
  }, [drafts, groups]);
  const adopt = (fresh: Loaded, message: string) => {
    setUncertain(false);
    onSaved(fresh);
    setDrafts(fresh.drafts);
    setGroups(fresh.groups);
    setCut(fresh.cut);
    setReprice(false);
    setPreview(null);
    setStatus(message);
  };
  const revert = () => {
    setDrafts(loaded.drafts);
    setGroups(loaded.groups);
    setCut(loaded.cut);
    setReprice(false);
  };
  const reset = async () => {
    if (uncertain) {
      // Прошлый Save мог дойти: прежние строки, возможно, уже неправда.
      setSaving(true);
      try {
        adopt(await load(id), t('The lines were read from the server again.'));
      } catch (e) {
        setStatus(t('The lines could not be read: {message}. Try Cancel again.', { message: failure(e).message }));
      } finally {
        setSaving(false);
      }
      return;
    }
    revert();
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
          const grouped = rebaseGroups(groups, loaded.groups, fresh.groups, uncertain);
          const alive = new Set(grouped.groups.map((group) => group.key));
          /** Группа строки теперь: своя новая могла и сохраниться, чужую могли удалить. */
          const regroup = (line: LineDraft): LineDraft => {
            // Группу, которой пользователь не касался, скажет сервер.
            if (loaded.drafts.some((l) => l.key === line.key && l.groupKey === line.groupKey)) return line;
            const groupKey = line.groupKey === null ? null : (grouped.saved.get(line.groupKey) ?? line.groupKey);
            return { ...line, groupKey: groupKey !== null && alive.has(groupKey) ? groupKey : null };
          };
          const next = rebase(drafts.map(regroup), loaded.drafts, fresh.drafts, uncertain, calculated, new Map(fresh.groups.map((g) => [g.key, g.start])));
          const nextCut = rebaseCut(cut, loaded.cut, fresh.cut);
          const lost = [...next.lost, ...grouped.lost];
          const done =
            linesRequest(next.drafts, fresh.drafts, reprice) === null && Object.keys(cutChanges(nextCut, fresh.cut)).length === 0 &&
            grouped.groups.length === fresh.groups.length && !grouped.groups.some((group) => isGroupEdited(group, fresh.groups));
          setUncertain(false);
          onSaved(fresh);
          setDrafts(next.drafts);
          setGroups(grouped.groups);
          setCut(nextCut);
          setPreview(null);
          setStatus(
            lost.length > 0
              ? t(done
                  ? 'Deleted on the server together with your changes: {names}. Check the lines.'
                  : 'Deleted on the server together with your changes: {names}. Check the lines and save the rest.', { names: lost.join(', ') })
              : !done
                ? t('The lines have changed on the server. Your changes are still here: check them and save again.')
                : uncertain
                  ? t('Saved')
                  : t('The lines have changed on the server and already match your changes.'),
          );
          setSaving(false);
          return;
        } catch (failed) {
          error = failure(failed);
        }
      }
      setPreview({ request: requestText, answer: current?.answer ?? null, keys: request.keys, groupKeys: request.groupKeys, error, shown: preview?.shown ?? null });
      setSaving(false);
      return;
    }
    try {
      adopt(await load(id), t('Saved'));
    } catch (e) {
      // Сохранено, но не перечиталось: повторный Save добавил бы строки ещё раз.
      revert();
      setStatus(t('Saved, but the page could not be refreshed: {message}. Reload it.', { message: failure(e).message }));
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

  // Одной строкой: прежние названия — прежний список, что бы в группе ни набирали.
  const named = JSON.stringify(groups.map((group) => [group.key, group.name]));
  const groupNames = useMemo(() => JSON.parse(named) as [string, string][], [named]);
  const sheet = useMemo<Sheet>(
    () => ({
      open, saving, canAdd, canEdit, canRemove, canGroup, fields, groups: groupNames, showStart, showTerm, showDiscount, showMargin, columns, currency,
      effectiveDate: quote.effective_date,
    }),
    [open, saving, canAdd, canEdit, canRemove, canGroup, fields, groupNames, showStart, showTerm, showDiscount, showMargin, columns, currency, quote.effective_date],
  );
  const price = (value: unknown) => amount(value, currency);

  const messagesOf = useMemo(() => {
    const found = new Map<string | null, RuleMessage[]>();
    for (const message of rules?.messages ?? []) found.set(message.line_id, [...(found.get(message.line_id) ?? []), message]);
    return found;
  }, [rules]);
  const messagesFor = (line: string | null) => {
    const messages = messagesOf.get(line);
    return messages && <RuleMessages messages={messages} busy={saving || stale} onAdd={fulfil} />;
  };
  const withdrawn = useMemo(() => new Set(answer.withdrawn), [answer.withdrawn]);

  /** Строка правила, которой в базе ещё нет: править её можно после сохранения. */
  const comingRow = (line: RecordData) => (
    <tr key={line.id}>
      <td style={line.parent_line_id == null ? undefined : { paddingInlineStart: 28 }}>
        {(line.parent_line_id != null && offered.get(String(line.product_id))) || (entryNames.get(String(line.pricebook_entry_id)) ?? '…')}
        {rules?.added[line.id] !== undefined && <div className="hint">{t('Added by the rule “{name}” when you save', { name: String(rules.added[line.id]) })}</div>}
        {line.bundle_error != null && <div className="warning">{String(line.bundle_error)}</div>}
        {line.configuration_error != null && <div className="warning">{String(line.configuration_error)}</div>}
        {line.price_error != null && <div className="warning">{String(line.price_error)}</div>}
        {messagesFor(line.id)}
      </td>
      <td>{quantityText(line.quantity)}</td>
      {showStart && <td>{formatDate(line.start_date)}</td>}
      {showTerm && <td className="nowrap">{line.selling_model === 'Term' && (line.end_date ? t('until {date}', { date: formatDate(line.end_date) }) : line.term != null && `${String(line.term)} × ${termName(line.billing_period)}`)}</td>}
      {readable('list_price') && <td className="number">{price(line.list_price)}{derivedHint(line, currency) !== '' && <div className="hint">{derivedHint(line, currency)}</div>}</td>}
      {showDiscount && <td />}
      {readable('unit_price') && <td className="number">{price(line.unit_price)}</td>}
      <td className="number">{price(line.total_price)}</td>
      {showMargin && <MarginCell record={line} currency={currency} />}
      <td />
    </tr>
  );

  /** Почему скидка вышла не вся. */
  const cutTroubles = String(answer.quote?.discount_error ?? '').split('\n').filter(Boolean);

  /** Сколько дала скидка: «−100.00». */
  const given = (record: RecordData | null | undefined) => (Number(record?.discount_given ?? 0) > 0 ? `−${price(record?.discount_given)}` : '');

  /** Строки по группам: сначала те, что вне групп. */
  const sections = [null, ...groups].map((group) => ({ group, lines: [] as LineDraft[], coming: [] as RecordData[] }));
  const sectionOf = new Map(sections.map((section) => [section.group?.key ?? null, section]));
  const placeIn = (key: string | null) => sectionOf.get(key) ?? sections[0]!;
  for (const draft of drafts) placeIn(draft.groupKey).lines.push(draft);
  for (const line of coming.get(null) ?? []) placeIn(groupKeyIn(line.quote_group_id)).coming.push(line);

  const groupRow = (group: GroupDraft, lines: LineDraft[]) => {
    const shown = calculatedGroups.get(group.key);
    const editable = groupCutFields(group);
    const invalid = errorGroup === group.key;
    const errorId = `error-group-${group.key}`;
    const day = (name: 'start' | 'end', field: string, label: string) => (
      <label>
        {label}{' '}
        <input
          type="date"
          aria-label={`${label}, ${group.name}`}
          aria-invalid={invalid && error instanceof ApiError && error.field === field}
          aria-describedby={invalid ? errorId : undefined}
          disabled={!editable.has(field) || saving}
          value={group[name]}
          onChange={(e) => changeGroup(group.key, { [name]: e.target.value })}
        />
      </label>
    );
    // Удаляется вместе со строками: на них нужно своё право.
    const removable = open && (group.id === null || groupRights?.delete === true) && (canRemove || lines.every((line) => line.id === null));
    return (
      <tr className="line-group">
        <th colSpan={columns - 2 - Number(showMargin)} scope="rowgroup">
          <div className="group-fields">
            <input
              id={`group-${group.key}-name`}
              type="text"
              aria-label={t('Name of the group {name}', { name: group.name })}
              aria-invalid={invalid && (error instanceof ApiError ? error.field === 'name' : group.name.trim() === '')}
              aria-describedby={invalid ? errorId : undefined}
              maxLength={80}
              disabled={!editable.has('name') || saving}
              value={group.name}
              onChange={(e) => changeGroup(group.key, { name: e.target.value })}
            />
            {groupDescribe?.fields.some((f) => f.name === 'start_date') && day('start', 'start_date', t('From'))}
            {groupDescribe?.fields.some((f) => f.name === 'end_date') && day('end', 'end_date', t('to'))}
            {groupDescribe?.fields.some((f) => f.name === 'discount_percent') && (
              <CutInput title={t('Discount')} label={t('Discount of {name}', { name: group.name })} cut={group.cut} fields={editable} disabled={saving} onChange={(next) => changeGroup(group.key, { cut: next })} />
            )}
          </div>
          {given(shown) !== '' && <div className="hint">{t('Discount: {amount}', { amount: given(shown) })}</div>}
          {shown?.discount_error != null && <div className="warning">{String(shown.discount_error)}</div>}
          {invalid && (
            <div className="field-error" id={errorId} role="alert">
              {error?.message}
            </div>
          )}
          {group.start !== '' && group.end !== '' && canAdd && canGroup && groupRights?.create === true && groupSettable('start_date') && lines.length > 0 && (
            <button type="button" className="link" disabled={saving || stale} aria-label={t('Add the next period after {name}', { name: group.name })} onClick={() => continueGroup(group)}>
              {t('Add the next period')}
            </button>
          )}
        </th>
        <td className="number total">{shown?.total === undefined ? '' : price(shown.total ?? 0)}</td>
        {showMargin && <td />}
        <td className="row-actions">
          {removable && (
            <button type="button" disabled={saving} aria-label={t(lines.length > 0 ? 'Remove {name} with its lines' : 'Remove {name}', { name: group.name })} onClick={() => removeGroup(group)}>
              ×
            </button>
          )}
        </td>
      </tr>
    );
  };

  const lineRow = (draft: LineDraft) => {
    const line = calculated.get(draft.key);
    const parent = draft.parentKey === null ? undefined : byKey.get(draft.parentKey);
    const component = parent && offerOf(parent.key)?.components.find((c) => c.id === draft.componentId);
    const offer = open ? offerOf(draft.key) : undefined;
    let level = 0;
    for (let up = parent; up; up = up.parentKey === null ? undefined : byKey.get(up.parentKey)) level += 1;
    return (
      <QuoteLineRow
        draft={draft}
        line={line}
        old={before.get(draft.key)}
        steps={line && answer.pricing[line.id]}
        attributes={line && (answer.classes?.[`${String(line.product_id)}:${String(line.bundle_component_id)}`] ?? answer.classes?.[String(line.product_id)])}
        hidden={line && rules?.hidden[line.id]}
        choices={line && rules?.choices[line.id]}
        usage={line && answer.usage?.[line.id]}
        error={errorKey === draft.key ? error : null}
        corrected={!stale && isCorrected(draft, line)}
        removed={!stale && dirty && line === undefined}
        withdrawn={line !== undefined && withdrawn.has(line.id)}
        addedBy={line && rules?.added[line.id]}
        unlisted={line && unlisted.get(line.id)}
        level={level}
        bundle={parent && calculated.get(parent.key)}
        required={component?.is_required === true && component.product_id !== null}
        countEditable={component?.is_quantity_editable === true}
        dated={isDated(draft)}
        configurable={offer !== undefined}
        configured={configured === draft.key}
        explained={explained === draft.key}
        messages={line && messagesFor(line.id)}
        options={configured === draft.key && offer && bundleOptions(draft, offer, line)}
        sheet={sheet}
        actions={actions}
      />
    );
  };

  const bundleOptions = (draft: LineDraft, offer: BundleOffer, line: RecordData | undefined) => (
    <BundleOptions
      id={`configure-${draft.key}`}
      name={draft.entryName}
      offer={offer}
      bundle={line}
      currency={currency}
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
          const before = originals.get(bought.key)?.componentQuantity ?? '1';
          return rest.map((l) => (l.key === bought.key ? { ...l, componentQuantity: Number(before) === 0 ? added.componentQuantity : before } : l));
        });
      }}
      onRemove={(parts) => {
        setStatus('');
        setDrafts((list) => drop(list, parts));
      }}
      onEntry={(part, entry) => change(part.key, { entryId: entry.id })}
    />
  );

  return (
    <div className="page quote-lines">
      <header className="page-header">
        <div className="titles">
          <Link className="crumb" to={`/o/${QUOTE_OBJECT}/${id}`}>
            {t('Quote {name}', { name: String(quote.name) })}
          </Link>
          <h1>{t('Quote lines')}</h1>
        </div>
        {(canEdit || canAdd || canRemove) && (
          <div className="actions">
            {canEdit && (
              <button type="button" disabled={saving || reprice || loaded.drafts.length === 0} onClick={() => setReprice(true)}>
                {t('Update prices')}
              </button>
            )}
            <button type="button" disabled={saving || !(dirty || uncertain)} onClick={reset}>
              {t('Cancel')}
            </button>
            <button type="button" className="primary" disabled={saving || !dirty || (error !== null && !temporary)} onClick={save}>
              {saving ? t('Saving…') : t('Save')}
            </button>
          </div>
        )}
      </header>

      {blocker.state === 'blocked' && (
        <div className="card leave-question" role="alertdialog" aria-label={t('Unsaved changes')}>
          <span>{t('Leave without saving the changes?')}</span>
          <button type="button" className="danger" onClick={() => blocker.proceed()}>
            {t('Leave')}
          </button>
          <button type="button" autoFocus onClick={() => blocker.reset()}>
            {t('Keep editing')}
          </button>
        </div>
      )}
      {errorKey === undefined && errorGroup === undefined && <ErrorBanner error={error} />}
      {temporary && (
        <div>
          <button type="button" className="button" disabled={saving} onClick={() => setAttempt((n) => n + 1)}>
            {t('Try again')}
          </button>
        </div>
      )}
      <p className="hint" role="status">
        {status ||
          (uncertain && !dirty ? t('The last Save may have reached the server. Cancel reads the lines again.') : '') ||
          (reprice ? t('Prices are taken from the price book again. Save to keep them.') : '') ||
          (waiting ? t('This quote is waiting for approval: its lines cannot change until the approval is finished or recalled.') : '') ||
          (accepted ? t('This quote is accepted: its lines cannot change. Make a new quote instead.') : '')}
      </p>

      {messagesFor(null)}

      <section className="card">
        <table className={stale ? 'plain stale' : 'plain'}>
          <thead>
            <tr>
              <th>{t('Product')}</th>
              <th>{t('Quantity')}</th>
              {showStart && <th>{t('First day')}</th>}
              {showTerm && <th>{t('Term', {}, 'length')}</th>}
              {readable('list_price') && <th className="number">{t('List price')}</th>}
              {showDiscount && <th>{t('Discount')}</th>}
              {readable('unit_price') && <th className="number">{t('Net price')}</th>}
              <th className="number">{t('Total')}</th>
              {showMargin && <th className="number">{t('Margin')}</th>}
              <th aria-label={t('Actions')} />
            </tr>
          </thead>
          <tbody>
            {drafts.length === 0 && (
              <tr>
                <td colSpan={columns} className="hint">
                  {t('No lines yet. Add a product below.')}
                </td>
              </tr>
            )}
            {sections.map(({ group, lines, coming: comingHere }) => (
              <Fragment key={group?.key ?? 'none'}>
                {group ? groupRow(group, lines) : groups.length > 0 && lines.length + comingHere.length > 0 && (
                  <tr className="line-group">
                    <th colSpan={columns} scope="rowgroup">{t('Not in a group')}</th>
                  </tr>
                )}
                {lines.map((draft) => (
                  <Fragment key={draft.key}>
                    {lineRow(draft)}
                    {coming.get(draft.key)?.map(comingRow)}
                  </Fragment>
                ))}
                {comingHere.map(comingRow)}
              </Fragment>
            ))}
          </tbody>
          <tfoot>
            {quoteDescribe.fields.some((f) => f.name === 'discount_percent') && drafts.length + groups.length > 0 && (
              <tr>
                <th colSpan={columns - 2 - Number(showMargin)}>
                  <div className="quote-cut">
                    <CutInput title={t('Quote discount')} label={t('Quote discount')} cut={cut} fields={cutFields} disabled={saving} onChange={(next) => { setStatus(''); setCut(next); }} />
                  </div>
                  {cutTroubles.map((trouble) => (
                    <div key={trouble} className="warning">
                      {trouble}
                    </div>
                  ))}
                </th>
                <td className="number">{given(answer.quote)}</td>
                {showMargin && <td />}
                <td />
              </tr>
            )}
            <tr>
              <th colSpan={columns - 2 - Number(showMargin)}>{t('Total')}</th>
              <td className="number total">{answer.quote?.total === undefined ? '' : money(answer.quote.total ?? 0, currency)}</td>
              {showMargin && <MarginCell record={answer.quote} currency={currency} className="number total" />}
              <td />
            </tr>
          </tfoot>
        </table>
        {open && groupRights?.create === true && canGroup && (
          <div className="form-actions">
            <button type="button" id="add-group" disabled={saving} onClick={addGroup}>
              {t('Add a group')}
            </button>
          </div>
        )}
        {canAdd && (
          <fieldset className="field add-line" disabled={saving}>
            {groups.length > 0 && settable('quote_group_id') && (
              <>
                <label htmlFor="add-line-group">{t('Add to the group')}</label>
                <select id="add-line-group" value={groups.some((g) => g.key === target) ? target : ''} onChange={(e) => setTarget(e.target.value)}>
                  <option value="">{t('Not in a group')}</option>
                  {groups.map((g) => (
                    <option key={g.key} value={g.key}>
                      {g.name}
                    </option>
                  ))}
                </select>
              </>
            )}
            <label htmlFor="add-line">{t('Add a product')}</label>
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
