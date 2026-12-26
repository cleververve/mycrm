import { useEffect, useId, useLayoutEffect, useRef, useState, type ReactNode, type RefObject } from 'react';
import { Link } from 'react-router-dom';

import { api, type ObjectShare, type Sharing, type SharesPage, type UserShare } from '../api';
import { LIST_CHANGED_HINT, ignoreKeyRepeat } from '../lib/assignments';
import { t } from '../lib/i18n';
import {
  NO_USER_SHARES,
  SET_SHARES,
  SHARES_PAGE,
  SUBORDINATES_HINT,
  accessLabel,
  firstShares,
  hasMoreShares,
  noObjectShares,
  objectShareKey,
  readWriteHint,
  sharedRecordPath,
  throughOf,
  userShareKey,
  withMoreShares,
  type ShownShares,
} from '../lib/sharing';
import { ErrorBanner } from './ErrorBanner';
import { RecipientName, SharedBy, ShareRecipient } from './ShareRecipient';

type Props =
  | {
      /** Карточка пользователя: что открыто ему самому, его ролям и группам. */
      panel: 'user';
      userId: string;
    }
  | {
      /** Карточка роли или группы: что открыто ей. */
      panel: 'role' | 'group';
      id: string;
    }
  | {
      /** Настройка объекта: перечни всех его записей. */
      panel: 'object';
      object: string;
      /** Подпись объекта — в пустом обзоре и в подсказке про `read_write`. */
      objectLabel: string;
      sharing: Sharing | 'master';
    };

/**
 * Обзор ручного доступа для администратора (docs/record-sharing.md, MC-18) — только чтение:
 * «Shared records» карточки пользователя, роли и группы или «Manual sharing» настройки объекта. Снимают доступ
 * на карточке записи — туда ведёт ссылка строки.
 */
export function SharedRecords(props: Props) {
  if (props.panel === 'user') return <UserShares userId={props.userId} />;
  if (props.panel === 'object') {
    return <ObjectShares object={props.object} objectLabel={props.objectLabel} sharing={props.sharing} />;
  }
  return <SetShares kind={props.panel} id={props.id} />;
}

type Load<T> = (page: { offset: number; limit: number }, signal: AbortSignal) => Promise<SharesPage<T>>;

interface Pages<T> {
  /** Показанные строки; `null` — первая страница ещё не пришла (или не пришла с ошибкой). */
  shown: ShownShares<T> | null;
  loadError: Error | null;
  moreError: Error | null;
  busy: boolean;
  /** Число записей перечня на очередной странице отличалось от прежнего: строку могло сдвинуть мимо. */
  changed: boolean;
  showMore: () => void;
  body: RefObject<HTMLTableSectionElement | null>;
  heading: RefObject<HTMLHeadingElement | null>;
  moreButton: RefObject<HTMLButtonElement | null>;
}

/**
 * Страницы обзора: первая — при монтировании и при смене `source` (запись или объект), следующие —
 * «Show more». Запросы прежнего `source` и размонтированной панели отменяются.
 */
function usePages<T>(source: string, load: Load<T>, key: (row: T) => string): Pages<T> {
  const [loaded, setLoaded] = useState<{ source: string; shown: ShownShares<T> } | null>(null);
  const [failed, setFailed] = useState<{ source: string; error: Error } | null>(null);
  const [more, setMore] = useState<{ busy: boolean; error: Error | null }>({ busy: false, error: null });
  /** Перечень менялся, пока его листали: `total` очередной страницы не совпал с прежним. */
  const [changed, setChanged] = useState<{ source: string } | null>(null);
  const pending = useRef<AbortController | null>(null);
  const loadRef = useRef(load);
  loadRef.current = load;
  const body = useRef<HTMLTableSectionElement>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  const moreButton = useRef<HTMLButtonElement>(null);
  /**
   * Куда перевести фокус после запроса: число — с какой строки начинается догруженная порция (на её
   * первую ссылку), `'more'` — запрос кончился ошибкой, фокус возвращается на «Show more».
   */
  const focusFrom = useRef<number | 'more' | null>(null);
  /** Где был фокус, когда запрос начался: если он там и остался, пользователь его не уводил. */
  const focusOrigin = useRef<Element | null>(null);

  useEffect(() => {
    const controller = new AbortController();
    loadRef.current({ offset: 0, limit: SHARES_PAGE }, controller.signal).then(
      (page) => {
        if (!controller.signal.aborted) setLoaded({ source, shown: firstShares(page) });
      },
      (error: unknown) => {
        if (!controller.signal.aborted) {
          setFailed({ source, error: error instanceof Error ? error : new Error(String(error)) });
        }
      },
    );
    return () => {
      controller.abort();
      // Догрузка прежней записи (объекта) в новый обзор не попадает.
      pending.current?.abort();
      pending.current = null;
      focusFrom.current = null;
      setMore({ busy: false, error: null });
      setLoaded(null);
      setFailed(null);
      setChanged(null);
    };
  }, [source]);

  // Пока грузится новый `source`, строки прежнего не показываются.
  const shown = loaded?.source === source ? loaded.shown : null;

  // Синхронно с отрисовкой, а не после неё: нет кадра «строки есть, фокус на body», и проверки
  // сразу после появления строк видят уже перенесённый фокус.
  useLayoutEffect(() => {
    const from = focusFrom.current;
    if (from === null) return;
    focusFrom.current = null;
    // Пока шёл запрос, пользователь мог уйти в другое место — там фокус и остаётся. Своим он
    // считается, если потерян (`body`), на нажатой кнопке или там же, где был в начале запроса.
    const now = document.activeElement;
    if (now !== null && now !== document.body && now !== moreButton.current && now !== focusOrigin.current) return;
    if (from === 'more') {
      moreButton.current?.focus();
      return;
    }
    // Нажатая кнопка на время запроса заблокирована или пропала вместе с последней страницей —
    // фокус иначе потерялся бы. В порции может не быть ссылок (записи в корзине).
    const rows = Array.from(body.current?.rows ?? []).slice(from);
    const link = rows.map((r) => r.querySelector('a')).find((a) => a !== null);
    (link ?? moreButton.current ?? heading.current)?.focus();
  }, [shown, more]);

  const showMore = async () => {
    if (shown === null || pending.current !== null) return;
    const controller = new AbortController();
    pending.current = controller;
    focusOrigin.current = document.activeElement;
    setMore({ busy: true, error: null });
    try {
      const page = await loadRef.current({ offset: shown.next, limit: SHARES_PAGE }, controller.signal);
      if (controller.signal.aborted) return;
      focusFrom.current = shown.rows.length;
      if (page.total !== shown.total) setChanged({ source });
      setLoaded({ source, shown: withMoreShares(shown, page, key) });
      setMore({ busy: false, error: null });
    } catch (e) {
      if (controller.signal.aborted) return;
      focusFrom.current = 'more';
      setMore({ busy: false, error: e instanceof Error ? e : new Error(String(e)) });
    } finally {
      if (pending.current === controller) pending.current = null;
    }
  };

  return {
    shown,
    loadError: failed?.source === source ? failed.error : null,
    moreError: more.error,
    busy: more.busy,
    changed: changed?.source === source,
    showMore: () => void showMore(),
    body,
    heading,
    moreButton,
  };
}

/** Рамка обзора: заголовок, ошибка, «Loading…», пустой обзор или таблица, «Show more», подсказки. */
function Frame<T>({
  className,
  title,
  pages,
  empty,
  columns,
  row,
  hints,
}: {
  className: string;
  title: string;
  pages: Pages<T>;
  empty: string;
  columns: string[];
  row: (share: T) => ReactNode;
  hints: (string | null)[];
}) {
  const titleId = useId();
  const { shown } = pages;
  return (
    <section className={`card ${className}`} aria-labelledby={titleId}>
      <div className="related-header">
        <h2 id={titleId} ref={pages.heading} tabIndex={-1}>
          {title}
        </h2>
      </div>
      <ErrorBanner error={pages.loadError} />
      {shown === null ? (
        !pages.loadError && <p className="hint">{t('Loading…')}</p>
      ) : shown.rows.length === 0 ? (
        <p className="hint">{empty}</p>
      ) : (
        <table className="plain">
          <thead>
            <tr>
              {columns.map((c) => (
                <th key={c}>{c}</th>
              ))}
            </tr>
          </thead>
          <tbody ref={pages.body} onKeyDown={ignoreKeyRepeat}>
            {shown.rows.map(row)}
          </tbody>
        </table>
      )}
      <ErrorBanner error={pages.moreError} />
      {shown !== null && hasMoreShares(shown) && (
        <p className="hint">
          {t('Showing {shown} of {total}.', { shown: shown.rows.length, total: shown.total })}{' '}
          <button
            type="button"
            className="link"
            ref={pages.moreButton}
            disabled={pages.busy}
            onClick={pages.showMore}
            onKeyDown={ignoreKeyRepeat}
          >
            {pages.busy ? t('Loading…') : t('Show more')}
          </button>
        </p>
      )}
      {pages.changed && <p className="hint">{LIST_CHANGED_HINT}</p>}
      {hints.map(
        (hint) =>
          hint !== null && (
            <p className="hint" key={hint}>
              {hint}
            </p>
          ),
      )}
    </section>
  );
}

/** Запись строки: ссылка на карточку; в корзине — название и пометка; строки записи нет — Id. */
function RecordName({ object, share }: { object: string; share: UserShare | ObjectShare }) {
  const path = sharedRecordPath(object, share);
  if (path !== null) return <Link to={path}>{share.record_name}</Link>;
  if (share.record_name === null) return <span className="hint">{share.record_id}</span>;
  return (
    <>
      {share.record_name} <span className="hint">{t('in recycle bin')}</span>
    </>
  );
}

/** «Shared records» карточки пользователя: что открыто ему самому, его ролям и группам. */
function UserShares({ userId }: { userId: string }) {
  const pages = usePages<UserShare>(
    `user/${userId}`,
    (page, signal) => api.listUserShares(userId, page, signal),
    userShareKey,
  );
  return (
    <Frame
      className="user-shares"
      title={t('Shared records')}
      pages={pages}
      empty={NO_USER_SHARES}
      columns={[t('Record'), t('Object'), t('Access'), t('Through'), t('Shared by')]}
      row={(share) => {
        const through = throughOf(share);
        return (
          <tr key={userShareKey(share)}>
            <td>
              <RecordName object={share.object} share={share} />
            </td>
            <td>{share.object_label}</td>
            <td>{accessLabel(share.access)}</td>
            <td>{through === null ? t('Directly') : <RecipientName recipient={through} deleted={false} />}</td>
            <td>
              <SharedBy share={share} />
            </td>
          </tr>
        );
      }}
      hints={[SUBORDINATES_HINT]}
    />
  );
}

/** «Shared records» карточки роли или группы: что открыто ей. */
function SetShares({ kind, id }: { kind: 'role' | 'group'; id: string }) {
  const pages = usePages<UserShare>(
    `${kind}/${id}`,
    (page, signal) => (kind === 'role' ? api.listRoleShares : api.listGroupShares)(id, page, signal),
    userShareKey,
  );
  return (
    <Frame
      className={`${kind}-shares`}
      title={t('Shared records')}
      pages={pages}
      empty={SET_SHARES[kind].empty}
      columns={[t('Record'), t('Object'), t('Access'), t('Shared by')]}
      row={(share) => (
        <tr key={userShareKey(share)}>
          <td>
            <RecordName object={share.object} share={share} />
          </td>
          <td>{share.object_label}</td>
          <td>{accessLabel(share.access)}</td>
          <td>
            <SharedBy share={share} />
          </td>
        </tr>
      )}
      hints={[pages.shown?.rows.length ? SET_SHARES[kind].hint : null, SET_SHARES[kind].outer]}
    />
  );
}

/** «Manual sharing» настройки объекта: перечни всех его записей. */
function ObjectShares({
  object,
  objectLabel,
  sharing,
}: {
  object: string;
  objectLabel: string;
  sharing: Sharing | 'master';
}) {
  const pages = usePages<ObjectShare>(
    `object/${object}`,
    (page, signal) => api.listObjectShares(object, page, signal),
    objectShareKey,
  );
  return (
    <Frame
      className="object-shares"
      title={t('Manual sharing')}
      pages={pages}
      empty={noObjectShares(objectLabel)}
      columns={[t('Record'), t('Shared with'), t('Access'), t('Shared by')]}
      row={(share) => (
        <tr key={objectShareKey(share)}>
          <td>
            <RecordName object={object} share={share} />
          </td>
          <td>
            <ShareRecipient share={share} />
          </td>
          <td>{accessLabel(share.access)}</td>
          <td>
            <SharedBy share={share} />
          </td>
        </tr>
      )}
      hints={[readWriteHint(sharing, objectLabel)]}
    />
  );
}
