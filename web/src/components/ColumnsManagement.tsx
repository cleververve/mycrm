import { useMemo, useState } from 'react';

import { GridColumnsManagement } from '@cleververve/datagrid';

import { t } from '../lib/i18n';
import type { FieldGroup } from '../lib/relatedFields';

/**
 * Выбор колонок списка. Вместе с полями связанных записей их набирается больше
 * сотни, поэтому показаны поля одной группы: самой записи либо одной из ссылок.
 * «Show/Hide All» действует на неё же.
 */
export function ColumnsManagement({ groups }: { groups: FieldGroup[] }) {
  const [link, setLink] = useState('');
  const names = useMemo(() => groups.find((g) => g.link === link)?.fields ?? [], [groups, link]);
  return (
    <>
      {groups.length > 1 && (
        <label className="columns-group">
          {t('Fields of')}
          <select value={link} onChange={(e) => setLink(e.target.value)}>
            {groups.map((g) => (
              <option key={g.link} value={g.link}>
                {g.label}
              </option>
            ))}
          </select>
        </label>
      )}
      {/* По алфавиту, чтобы список не перестраивался под рукой, когда колонки включают и выключают. */}
      <GridColumnsManagement sort="asc" getTogglableColumns={() => names} />
    </>
  );
}
