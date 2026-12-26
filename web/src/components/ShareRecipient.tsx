import { Link } from 'react-router-dom';

import type { RecordShare, UserShare } from '../api';
import { formatDateTime } from '../lib/fields';
import { t } from '../lib/i18n';
import { RECIPIENT_OBJECT, kindLabel, recipientOf, sharedByName, type Recipient } from '../lib/sharing';

// Общее у панели «Sharing» карточки записи, обзоров ручного доступа для администратора
// (`SharedRecords`) и состава группы (`GroupMembers`): как показан получатель и кто его добавил.

/**
 * Пользователь, роль или группа: ссылка на карточку, у роли и группы — пометка вида. Лежащие в
 * корзине — название без ссылки (она вела бы на «не найдено») и пометка «in recycle bin». `id` —
 * элементу с названием: на него переводят фокус.
 */
export function RecipientName({ recipient, deleted, id }: { recipient: Recipient; deleted: boolean; id?: string }) {
  const label = kindLabel(recipient.kind);
  return (
    <>
      {deleted ? (
        <span id={id} tabIndex={id === undefined ? undefined : -1}>
          {recipient.name}
        </span>
      ) : (
        <Link id={id} to={`/o/${RECIPIENT_OBJECT[recipient.kind]}/${recipient.id}`}>
          {recipient.name}
        </Link>
      )}
      {label !== null && (
        <>
          {' '}
          <span className="hint">{label}</span>
        </>
      )}
      {deleted && (
        <>
          {' '}
          <span className="hint">{t('in recycle bin')}</span>
        </>
      )}
    </>
  );
}

/** Получатель строки перечня записи. */
export function ShareRecipient({ share }: { share: RecordShare }) {
  return <RecipientName recipient={recipientOf(share)} deleted={share.deleted} />;
}

/** Кто и когда открыл запись; того, кто открыл, уже нет — прочерк. */
export function SharedBy({ share }: { share: Pick<UserShare, 'created_by_id' | 'created_by_name' | 'created_date'> }) {
  return (
    <>
      {sharedByName(share)} <span className="hint">{formatDateTime(share.created_date)}</span>
    </>
  );
}
