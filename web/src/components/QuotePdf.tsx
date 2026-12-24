import { useState } from 'react';

import { api } from '../api';
import { useAsync } from '../hooks';
import { download } from '../lib/csv';

interface Props {
  quote: string;
  onError: (error: Error | null) => void;
}

/** Документ квоты: шаблон выбирают, только если их несколько. */
export function QuotePdf({ quote, onError }: Props) {
  // Список не пришёл — печатаем обычным шаблоном: скажет, что не так, сама печать.
  const { data: templates } = useAsync((signal) => api.listQuoteTemplates(signal).then((r) => r.templates), []);
  const [chosen, setChosen] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const print = async () => {
    if (busy) return;
    setBusy(true);
    onError(null);
    try {
      const { name, content } = await api.quotePdf(quote, chosen);
      download(name, content);
    } catch (e) {
      onError(e instanceof Error ? e : new Error(String(e)));
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      {templates && templates.length > 1 && (
        <select className="pdf-template" aria-label="PDF template" value={chosen ?? templates[0]?.id} disabled={busy} onChange={(e) => setChosen(e.target.value)}>
          {templates.map((template) => (
            <option key={template.id} value={template.id}>
              {template.label}
            </option>
          ))}
        </select>
      )}
      {/* Не `disabled`: у выключенной кнопки пропал бы фокус. */}
      <button type="button" aria-disabled={busy} onClick={print}>
        {busy ? 'Preparing…' : 'PDF'}
      </button>
    </>
  );
}
