import { Link } from 'react-router-dom';

import type { RecordShare, UserShare } from '../api';
import { formatDateTime } from '../lib/fields';
import { RECIPIENT_OBJECT, recipientOf, sharedByName } from '../lib/sharing';

// Общее у панели «Sharing» карточки записи и обзоров ручного доступа для администратора
// (`SharedRecords`): как показан получатель и кто открыл ему запись.

/**
 * Получатель строки перечня: ссылка на его карточку, у роли — пометка «Role». Получатель в
 * корзине — название без ссылки (она вела бы на «не найдено») и пометка «in recycle bin».
 */
export function ShareRecipient({ share }: { share: RecordShare }) {
  const recipient = recipientOf(share);
  return (
    <>
      {share.deleted ? (
        recipient.name
      ) : (
        <Link to={`/o/${RECIPIENT_OBJECT[recipient.kind]}/${recipient.id}`}>{recipient.name}</Link>
      )}
      {recipient.kind === 'role' && (
        <>
          {' '}
          <span className="hint">Role</span>
        </>
      )}
      {share.deleted && (
        <>
          {' '}
          <span className="hint">in recycle bin</span>
        </>
      )}
    </>
  );
}

/** Кто и когда открыл запись; того, кто открыл, уже нет — прочерк. */
export function SharedBy({ share }: { share: Pick<UserShare, 'created_by_id' | 'created_by_name' | 'created_date'> }) {
  return (
    <>
      {sharedByName(share)} <span className="hint">{formatDateTime(share.created_date)}</span>
    </>
  );
}
