import { useState } from 'react';

import { api, type FieldMeta, type ObjectDescribe } from '../api';
import { useAsync } from '../hooks';
import { fieldRemovalEffects } from '../lib/schema';
import { RemovalPanel } from './RemovalPanel';

interface FieldRemovalProps {
  describe: ObjectDescribe;
  field: FieldMeta;
  onDeleted: (describe: ObjectDescribe) => void;
  onCancel: () => void;
}

/** Удаление своего поля: что пропадёт вместе с ним, что мешает, подтверждение именем. */
export function FieldRemoval({ describe, field, onDeleted, onCancel }: FieldRemovalProps) {
  const usage = useAsync((signal) => api.fieldUsage(describe.name, field.name, signal), [describe.name, field.name]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<Error | null>(null);

  const remove = async () => {
    setBusy(true);
    setError(null);
    try {
      onDeleted(await api.deleteField(describe.name, field.name));
    } catch (e) {
      setError(e instanceof Error ? e : new Error(String(e)));
      setBusy(false);
      // Отказ мог прийти из-за того, что появилось с прошлой проверки.
      usage.reload();
    }
  };

  return (
    <RemovalPanel
      what={`field “${field.label}”`}
      name={field.name}
      loading={!usage.data && !usage.error}
      error={error ?? usage.error}
      blockers={usage.data?.blockers ?? []}
      effects={usage.data ? fieldRemovalEffects(field, describe.label, usage.data) : []}
      mentions={usage.data?.triggers ?? []}
      mentionHint={`These triggers mention “${field.name}” in their code and will fail if they still use the field — check them:`}
      busy={busy}
      onConfirm={remove}
      onCancel={onCancel}
    />
  );
}
