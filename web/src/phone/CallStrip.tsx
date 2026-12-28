import { useEffect, useRef } from 'react';

import type { RecordData } from '../api';
import { t } from '../lib/i18n';
import { CallButtons, Elapsed, phaseOf, stateText, useFocusAfterPress } from './CallParts';
import { isLive, otherNumber } from './calls';
import { usePhone } from './context';

interface Props {
  /** Запись Phone Call открытой карточки. */
  record: RecordData;
  /** Карточку правят: перечитывать её сейчас нельзя. */
  editing: boolean;
  /** Телефон сохранил эту запись, и на карточке — прежняя. */
  onStale: () => void;
}

/** Идущий звонок на своей карточке: те же кнопки, что в панели Phone. */
export function CallStrip({ record, editing, onStale }: Props) {
  const phone = usePhone();
  const savedAt = phone?.saved.get(record.id);
  // По времени записи, а не по числу сохранений: карточка могла загрузиться и до, и после любого из них.
  const stale = savedAt !== undefined && savedAt > Date.parse(String(record.system_modstamp ?? record.last_modified_date));
  const reread = useRef(onStale);
  reread.current = onStale;
  useEffect(() => {
    if (stale && !editing) reread.current();
  }, [stale, savedAt, editing]);

  const call = phone?.calls.find(({ call, recordId }) => recordId === record.id && isLive(call))?.call;
  const root = useRef<HTMLDivElement>(null);
  const onPress = useFocusAfterPress(call && phaseOf(call), () => root.current?.querySelector('button') ?? root.current?.closest<HTMLElement>('.content-body'));

  return (
    <div className="call-strip card" ref={root} hidden={!call} role="group" aria-label={t('Phone')}>
      {phone && call && (
        <>
          <strong>{stateText(call)}</strong>
          <span className="call-number">{otherNumber(call)}</span>
          <Elapsed call={call} />
          <span className="form-actions">
            <CallButtons call={call} phone={phone} onPress={onPress} />
          </span>
        </>
      )}
    </div>
  );
}
