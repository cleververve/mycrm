import { useLayoutEffect, useRef, useState } from 'react';

import { api, type ObjectDescribe, type RevealedField } from '../api';
import { useAsync, type FormulaCheck } from '../hooks';
import { FORMULA_FUNCTIONS, insertAt, insertableFields, revealText } from '../lib/formula';
import { rich, t } from '../lib/i18n';

interface Props {
  object: ObjectDescribe;
  /** Поле, чью формулу правят; `null` — новое. */
  field: string | null;
  value: string;
  error: Error | null;
  checked: FormulaCheck | null;
  /** Проверить не удалось: сбой связи, а не ошибка в формуле. */
  failed: Error | null;
  onChange: (value: string) => void;
}

/** Текст формулы: вставка полей, справочник функций, итог проверки. */
export function FormulaEditor({ object, field, value, error, checked, failed, onChange }: Props) {
  const area = useRef<HTMLTextAreaElement>(null);
  /** Куда встать после вставки: значение поля ставит родитель, курсор — после него. */
  const [cursor, setCursor] = useState<number | null>(null);
  /** Ссылка, через которую берут поле связанной записи; пусто — поля самой записи. */
  const [link, setLink] = useState('');
  const [chosen, setChosen] = useState('');
  const links = object.fields.filter((f) => f.references !== null);
  const target = links.find((f) => f.name === link)?.references ?? null;
  const related = useAsync((signal) => (target ? api.describe(target, signal) : Promise.resolve(null)), [target]);
  const source = target === null ? object : related.data?.name === target ? related.data : null;
  const fields = [...(source?.fields ?? []), ...(source?.attributes ?? [])];

  useLayoutEffect(() => {
    if (cursor === null) return;
    area.current?.focus();
    area.current?.setSelectionRange(cursor, cursor);
    setCursor(null);
  }, [cursor]);

  const insert = (text: string) => {
    const { selectionStart, selectionEnd } = area.current ?? { selectionStart: value.length, selectionEnd: value.length };
    const next = insertAt(value, selectionStart, selectionEnd, text);
    onChange(next.value);
    setCursor(next.cursor);
  };

  return (
    <div className="field wide formula">
      <label htmlFor="field-formula">{t('Formula')}</label>
      <textarea
        ref={area}
        id="field-formula"
        rows={6}
        spellCheck={false}
        autoCapitalize="off"
        maxLength={5000}
        value={value}
        aria-describedby="field-formula-status field-formula-hint"
        aria-invalid={error ? true : undefined}
        onChange={(e) => onChange(e.target.value)}
      />
      <div id="field-formula-status" role="status">
        {error ? (
          <div className="field-error">{error.message}</div>
        ) : checked ? (
          <div className="hint">{t('The formula is correct.')}</div>
        ) : failed ? (
          <div className="warning">{t('Could not check the formula: {message}. Trying again…', { message: failed.message })}</div>
        ) : null}
      </div>
      <Reveals reveals={checked?.reveals ?? []} object={object.name} />
      <div className="formula-insert">
        <label htmlFor="formula-link">{t('Fields of')}</label>
        <select
          id="formula-link"
          value={link}
          onChange={(e) => {
            setLink(e.target.value);
            setChosen('');
          }}
        >
          <option value="">{t('this record')}</option>
          {links.map((f) => (
            <option key={f.name} value={f.name}>
              {f.label}
            </option>
          ))}
        </select>
        <label htmlFor="formula-insert">{t('Field')}</label>
        <select id="formula-insert" value={chosen} onChange={(e) => setChosen(e.target.value)}>
          <option value="">{t('— Select —')}</option>
          {insertableFields(fields, target === null ? field : null).map((f) => (
            <option key={f.name} value={f.name}>
              {f.label} ({f.name})
            </option>
          ))}
        </select>
        {/* Кнопкой, а не самим выбором: с клавиатуры список меняет значение на каждой стрелке. */}
        <button
          type="button"
          disabled={chosen === ''}
          onClick={() => insert(target === null ? chosen : `${link}.${chosen}`)}
        >
          {t('Insert field')}
        </button>
      </div>
      {related.error && <div className="field-error">{related.error.message}</div>}
      <div className="hint" id="field-formula-hint">
        {rich('For example: <code>{example}</code>. A field of a related record goes through the lookup: <code>{path}</code>. Text is joined with <code>{operator}</code>. What cannot be calculated, such as division by zero, is left empty.', {
          example: 'IF(amount > 1000, "Big", "Small")', // not-translated: пример формулы
          path: 'account_id.industry',
          operator: '&',
          code: (text) => <code>{text}</code>,
        })}
      </div>
      <details>
        <summary>{t('Functions')}</summary>
        {FORMULA_FUNCTIONS.map(({ group, items }, index) => (
          <section key={index}>
            <h3>{group}</h3>
            <dl>
              {items.map((f) => (
                <div key={f.usage}>
                  <dt>
                    <code>{f.usage}</code>
                  </dt>
                  <dd>{f.hint}</dd>
                </div>
              ))}
            </dl>
          </section>
        ))}
      </details>
    </div>
  );
}

/** Предупреждение: доступ решают права на саму формулу, а не на поля внутри неё. */
export function Reveals({ reveals, object }: { reveals: RevealedField[]; object: string }) {
  if (reveals.length === 0) return null;
  return (
    <div className="warning" data-reveals>
      <p>
        {t('A role that can read this formula sees its result, even if the fields in it are hidden from the role. The formula uses:')}
      </p>
      <ul>
        {reveals.map((r) => (
          <li key={`${r.object}.${r.field}`}>{revealText(r, object)}</li>
        ))}
      </ul>
    </div>
  );
}
