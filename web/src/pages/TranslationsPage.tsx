import { useRef, useState } from 'react';
import { Link, useParams } from 'react-router-dom';

import { api, type TranslationChange, type TranslationItem, type TranslationKind, type TranslationState } from '../api';
import { ErrorBanner } from '../components/ErrorBanner';
import { LeaveGuard } from '../components/LeaveGuard';
import { useAsync, useDebounced } from '../hooks';
import { decodeCsv, downloadCsv } from '../lib/csv';
import { t } from '../lib/i18n';
import { changesFromCsv, itemKey, itemsToCsv, KINDS, LANGUAGES_PATH } from '../lib/translations';

const PAGE = 50;
/** Столько сервер принимает за раз. */
const BATCH = 5000;
const asError = (e: unknown) => (e instanceof Error ? e : new Error(String(e)));

/** Переводы одного языка (маршрут `/languages/:code`). Только для администратора. */
export function TranslationsPage() {
  const { code = '' } = useParams();
  return <Translations key={code} code={code} />;
}

function Translations({ code }: { code: string }) {
  const { data: languages, error: noLanguages } = useAsync((signal) => api.languages(signal), []);
  const [kind, setKind] = useState<TranslationKind | ''>('');
  const [state, setState] = useState<TranslationState | ''>('');
  const [typed, setTyped] = useState('');
  const q = useDebounced(typed, 300);
  const [offset, setOffset] = useState(0);
  // Отбор на экране сейчас: пока сохраняли, его могли сменить.
  const asked = useRef('');
  asked.current = JSON.stringify([kind, state, q, offset]);
  const { data, error, reload, setData } = useAsync(
    (signal) => api.translations(code, { kind, state, q, offset, limit: PAGE }, signal),
    [code, kind, state, q, offset],
    { keep: true },
  );
  /** Набранное: ключ строки → перевод. Переживает переход к другой странице и другой отбор. */
  const [drafts, setDrafts] = useState<Readonly<Record<string, TranslationChange>>>({});
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState<Error | null>(null);
  const [status, setStatus] = useState('');
  const file = useRef<HTMLInputElement>(null);
  const language = languages?.languages.find((one) => one.code === code);
  if (!languages) return noLanguages ? <ErrorBanner error={noLanguages} /> : <p className="empty">{t('Loading…')}</p>;
  if (!language) return <p className="empty">{t('This language is not in the list.')}</p>;

  const changed = Object.values(drafts);
  const narrow = (change: () => void) => {
    change();
    setOffset(0);
  };
  const run = async (work: () => Promise<string>) => {
    setBusy(true);
    setFailed(null);
    setStatus('');
    try {
      setStatus(await work());
    } catch (e) {
      setFailed(asError(e));
    } finally {
      setBusy(false);
    }
  };
  const save = async (changes: TranslationChange[]) => {
    let saved = 0;
    try {
      for (; saved < changes.length; saved += BATCH) await api.saveTranslations(code, changes.slice(saved, saved + BATCH));
    } catch (e) {
      if (saved === 0) throw e;
      reload();
      throw new Error(`${t('Saved before the error: {count}.', { count: saved })} ${asError(e).message}`);
    }
    // Набранное снимут, когда на экране уже сохранённое.
    const page = await api.translations(code, { kind, state, q, offset, limit: PAGE });
    if (asked.current !== JSON.stringify([kind, state, q, offset])) reload();
    else if (page.items.length === 0 && offset > 0) setOffset(0);
    else setData(page);
  };
  const everything = async () => (await api.translations(code, { kind: '', state: '', q: '', offset: 0, limit: 0 })).items;
  const download = () =>
    run(async () => {
      const { items } = await api.translations(code, { kind, state, q, offset: 0, limit: 0 });
      downloadCsv(`translations-${code}.csv`, itemsToCsv(items));
      return t('{count, plural, one {# text is in the file.} other {# texts are in the file.}}', { count: items.length });
    });
  const upload = (chosen: File) =>
    run(async () => {
      const { changes, unknown, outdated } = changesFromCsv(decodeCsv(await chosen.arrayBuffer(), 'auto').text, await everything());
      await save(changes);
      return [
        t('{count, plural, one {# translation is loaded.} other {# translations are loaded.}}', { count: changes.length }),
        unknown > 0 && t('{count, plural, one {# row was skipped: CRM has no such text.} other {# rows were skipped: CRM has no such texts.}}', { count: unknown }),
        outdated > 0 && t('{count, plural, one {# row was skipped: its text has changed since.} other {# rows were skipped: their texts have changed since.}}', { count: outdated }),
      ]
        .filter(Boolean)
        .join(' ');
    });
  const total = data?.total ?? 0;
  const missing = Object.values(data?.counts ?? {}).reduce((sum, one) => sum + one.missing, 0);
  const outdated = Object.values(data?.counts ?? {}).reduce((sum, one) => sum + one.outdated, 0);

  return (
    <div className="page translations">
      <header className="page-header">
        <h1>
          <Link to={LANGUAGES_PATH}>{t('Languages')}</Link> / <bdi>{language.name}</bdi>
        </h1>
      </header>
      {changed.length > 0 && <LeaveGuard question={t('Translations are not saved. Leave without saving?')} />}
      <ErrorBanner error={failed ?? error} />
      <p className="hint" role="status">
        {status ||
          (data &&
            (missing + outdated === 0
              ? code !== 'en' && t('Everything is translated.')
              : t('Not translated: {missing}. Translated from a text that has changed since: {outdated}.', { missing, outdated })))}
      </p>
      <div className="inline-form">
        <select aria-label={t('What to translate')} value={kind} onChange={(e) => narrow(() => setKind(e.target.value as TranslationKind | ''))}>
          <option value="">{t('Everything')}</option>
          {/* На английском меняют только тексты страниц: названия правят там, где завели. */}
          {KINDS.filter(({ value }) => code !== 'en' || value === 'interface').map(({ value, label }) => {
            const left = data?.counts[value]?.missing ?? 0;
            return (
              <option key={value} value={value}>
                {left > 0 ? t('{kind} (not translated: {count})', { kind: label, count: left }) : label}
              </option>
            );
          })}
        </select>
        <select aria-label={t('Which translations')} value={state} onChange={(e) => narrow(() => setState(e.target.value as TranslationState | ''))}>
          <option value="">{t('Translated and not')}</option>
          <option value="missing">{t('Not translated')}</option>
          <option value="outdated">{t('The text has changed since')}</option>
          <option value="own">{t('Changed by us')}</option>
        </select>
        <input type="search" aria-label={t('Find a text')} placeholder={t('Find a text')} value={typed} onChange={(e) => narrow(() => setTyped(e.target.value))} />
        <button type="button" disabled={busy || total === 0} onClick={() => void download()}>
          {t('Download as CSV')}
        </button>
        <button type="button" disabled={busy || changed.length > 0} title={changed.length > 0 ? t('Save the translations typed below first') : undefined} onClick={() => file.current?.click()}>
          {t('Load a CSV file…')}
        </button>
        <input
          ref={file}
          type="file"
          accept=".csv,text/csv"
          hidden
          aria-label={t('CSV file with translations')}
          onChange={(e) => {
            const chosen = e.target.files?.[0];
            e.target.value = '';
            if (chosen) void upload(chosen);
          }}
        />
      </div>
      {data && data.items.length === 0 && <p className="empty">{t('Nothing here.')}</p>}
      {data && data.items.length > 0 && (
        <table className="plain translation-table">
          <thead>
            <tr>
              <th>{t('Text')}</th>
              <th>{language.name}</th>
            </tr>
          </thead>
          <tbody>
            {data.items.map((item) => (
              <Row
                key={itemKey(item)}
                item={item}
                code={code}
                direction={language.direction}
                busy={busy}
                draft={drafts[itemKey(item)]?.text ?? null}
                onType={(text) => {
                  setStatus('');
                  setDrafts(({ [itemKey(item)]: _, ...rest }) =>
                    text === (item.text ?? '') ? rest : { ...rest, [itemKey(item)]: { kind: item.kind, owner: item.owner, part: item.part, text } },
                  );
                }}
                onKeep={() => setDrafts((all) => ({ ...all, [itemKey(item)]: { kind: item.kind, owner: item.owner, part: item.part, text: item.text ?? '' } }))}
              />
            ))}
          </tbody>
        </table>
      )}
      <div className="form-actions">
        <button
          type="button"
          className="primary"
          disabled={busy || changed.length === 0}
          onClick={() =>
            void run(async () => {
              await save(changed);
              setDrafts({});
              return t('Saved.');
            })
          }
        >
          {changed.length > 0 ? t('{count, plural, one {Save # translation} other {Save # translations}}', { count: changed.length }) : t('Save')}
        </button>
        {changed.length > 0 && (
          <button type="button" disabled={busy} onClick={() => setDrafts({})}>
            {t('Cancel')}
          </button>
        )}
        {total > PAGE && (
          <>
            <button type="button" disabled={offset === 0} onClick={() => setOffset(Math.max(0, offset - PAGE))}>
              {t('Previous')}
            </button>
            <span className="hint">{t('{from}–{to} of {total}', { from: offset + 1, to: Math.min(offset + PAGE, total), total })}</span>
            <button type="button" disabled={offset + PAGE >= total} onClick={() => setOffset(offset + PAGE)}>
              {t('Next')}
            </button>
          </>
        )}
      </div>
    </div>
  );
}

interface RowProps {
  item: TranslationItem;
  code: string;
  direction: 'ltr' | 'rtl';
  busy: boolean;
  draft: string | null;
  onType: (text: string) => void;
  /** Текст изменился, а перевод по-прежнему верен. */
  onKeep: () => void;
}

function Row({ item, code, direction, busy, draft, onType, onKeep }: RowProps) {
  const value = draft ?? item.text ?? '';
  return (
    <tr>
      <td>
        <span className="translation-source">{item.source}</span>
        {item.place !== '' && item.place !== item.source && <span className="hint">{item.place}</span>}
        {item.outdated && draft === null && (
          <span className="hint">
            {t('The text has changed since it was translated.')}{' '}
            <button type="button" className="link" disabled={busy} onClick={onKeep}>
              {t('The translation is still right')}
            </button>
          </span>
        )}
      </td>
      <td>
        <textarea
          lang={code}
          dir={direction}
          rows={Math.min(8, Math.max(1, Math.ceil(item.source.length / 50), value.split('\n').length))}
          aria-label={t('Translation of “{text}”', { text: item.source })}
          placeholder={item.shipped ?? ''}
          value={value}
          disabled={busy}
          onChange={(e) => onType(e.target.value)}
        />
      </td>
    </tr>
  );
}
