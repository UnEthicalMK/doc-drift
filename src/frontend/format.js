// Evidence text formatting in the viewer's locale and time zone (from the
// Forge product context: context.locale, context.timezone). Pure, so it is
// unit-tested in Node. When two dates fall on the same local day, times are
// shown too, so "moved on 25 Nov, last edited 25 Nov" can't look contradictory.

const FALLBACK_LOCALE = 'en-GB';

/** Forge may give "en_US"; Intl wants "en-US". Invalid values fall back safely. */
export function safeLocale(locale) {
  const l = typeof locale === 'string' && locale ? locale.replace(/_/g, '-') : FALLBACK_LOCALE;
  try {
    return Intl.DateTimeFormat.supportedLocalesOf([l]).length ? l : FALLBACK_LOCALE;
  } catch {
    return FALLBACK_LOCALE;
  }
}

export function safeTimeZone(timeZone) {
  if (typeof timeZone !== 'string' || !timeZone) return 'UTC';
  try {
    new Intl.DateTimeFormat('en', { timeZone });
    return timeZone;
  } catch {
    return 'UTC';
  }
}

/** Calendar day key (YYYY-MM-DD) of an instant in a time zone. */
export function localDay(iso, timeZone) {
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return null;
  return new Intl.DateTimeFormat('en-CA', { timeZone: safeTimeZone(timeZone), year: 'numeric', month: '2-digit', day: '2-digit' }).format(ms);
}

export function formatInstant(iso, { locale, timeZone, withTime = false, withSeconds = false } = {}) {
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return '';
  const opts = { timeZone: safeTimeZone(timeZone), day: 'numeric', month: 'short', year: 'numeric' };
  if (withTime || withSeconds) Object.assign(opts, { hour: '2-digit', minute: '2-digit' });
  if (withSeconds) opts.second = '2-digit';
  return new Intl.DateTimeFormat(safeLocale(locale), opts).format(ms);
}

/**
 * Formats two related instants so they never look identical when they
 * differ: date only on different days, add time on the same day, add
 * seconds on the same minute.
 */
export function formatPair(aIso, bIso, ctx = {}) {
  const sameDay = localDay(aIso, ctx.timeZone) === localDay(bIso, ctx.timeZone);
  if (!sameDay) return [formatInstant(aIso, ctx), formatInstant(bIso, ctx)];
  const a = formatInstant(aIso, { ...ctx, withTime: true });
  const b = formatInstant(bIso, { ...ctx, withTime: true });
  if (a !== b) return [a, b];
  return [formatInstant(aIso, { ...ctx, withSeconds: true }), formatInstant(bIso, { ...ctx, withSeconds: true })];
}

/**
 * Human text for one evidence item. Falls back to the server's UTC message
 * when the item has no raw timestamps (older stored rows).
 * @param {{signal: string, message: string, data?: object}} e
 * @param {{locale?: string, timeZone?: string}} ctx
 */
export function evidenceText(e, ctx = {}) {
  const d = e?.data ?? {};
  if (e?.signal === 'work-moved-on' && d.changedAt && d.lastEditedAt) {
    const [changed, edited] = formatPair(d.changedAt, d.lastEditedAt, ctx);
    return `${d.key} moved to ${d.status} on ${changed}. This page was last edited ${edited}.`;
  }
  if (e?.signal === 'incident-cited' && d.createdAt) {
    const created = d.lastEditedAt ? formatPair(d.createdAt, d.lastEditedAt, ctx)[0] : formatInstant(d.createdAt, ctx);
    return `${d.key} linked this page on ${created}. No edits since.`;
  }
  return e?.message ?? '';
}
