import { CUT_KINDS, type CutDraft, type CutKind, type CutSplit } from '../lib/quoteGroups';
import { t } from '../lib/i18n';

interface Props {
  /** Подпись рядом с полем. */
  title: string;
  /** Имя для чтения с экрана: на странице таких скидок несколько. */
  label: string;
  cut: CutDraft;
  /** Поля, которые пользователь вправе менять. */
  fields: ReadonlySet<string>;
  disabled: boolean;
  onChange: (cut: CutDraft) => void;
}

/** Скидка на все строки квоты или группы: процент, сумма или итог, к которому прийти, и как её делить. */
export function CutInput({ title, label, cut, fields, disabled, onChange }: Props) {
  // Вид меняют двумя полями сразу: прежнее очищают, новое заполняют.
  const kinds = CUT_KINDS.filter((kind) => kind.value === cut.kind || (fields.has(kind.value) && fields.has(cut.kind)));
  return (
    <span className="cut">
      <label>
        {title}{' '}
        <input
          type="text"
          inputMode="decimal"
          aria-label={label}
          disabled={!fields.has(cut.kind) || disabled}
          value={cut.value}
          onChange={(e) => onChange({ ...cut, value: e.target.value })}
        />
      </label>
      <select
        aria-label={t('{label}: type', { label })}
        disabled={kinds.length === 1 || disabled}
        value={cut.kind}
        onChange={(e) => onChange({ ...cut, kind: e.target.value as CutKind })}
      >
        {kinds.map((kind) => (
          <option key={kind.value} value={kind.value}>
            {kind.label}
          </option>
        ))}
      </select>
      {/* Процент у каждой строки один и тот же: делить нечего. */}
      {cut.value.trim() !== '' && cut.kind !== 'discount_percent' && (
        <select
          aria-label={t('{label}: how it is split', { label })}
          disabled={!fields.has('discount_split') || disabled}
          value={cut.split}
          onChange={(e) => onChange({ ...cut, split: e.target.value as CutSplit })}
        >
          <option value="Proportionally">{t('by line totals')}</option>
          <option value="Equally">{t('equally between lines')}</option>
        </select>
      )}
    </span>
  );
}
