import { DateTime } from 'luxon';

export function comparisonPeriod(year, month, now = DateTime.now()) {
  const parsedYear = Number(year);
  if (!Number.isInteger(parsedYear) || parsedYear < 1970 || parsedYear > now.year ||
    (month !== 'year' && !/^(0[1-9]|1[0-2])$/.test(month))) throw new Error('Kies een geldige periode.');
  if (month !== 'year' && parsedYear === now.year && Number(month) > now.month) throw new Error('De gekozen maand ligt in de toekomst.');
  const count = month === 'year' ? (parsedYear === now.year ? now.month : 12) : 1;
  const first = month === 'year' ? 1 : Number(month);
  const months = Array.from({ length: count }, (_, index) => `${parsedYear}-${String(first + index).padStart(2, '0')}`);
  const label = month === 'year' ? String(parsedYear)
    : DateTime.fromObject({ year: parsedYear, month: first, day: 1 }).setLocale('nl').toFormat('LLLL yyyy');
  return { months, label, partial: month === 'year' && parsedYear === now.year };
}

export function compareHistoryPeriods(firstPeriod, secondPeriod, histories) {
  const summarize = period => {
    let rows;
    for (const month of period.months) {
      const history = histories[month];
      if (!Array.isArray(history?.series)) throw new Error('Verbruikshistorie voor een gekozen maand ontbreekt.');
      if (!rows) rows = new Map(history.series.map(item => [item.key, {
        key: item.key, label: item.label, unit: item.unit, estimated: item.estimated,
        value: null, complete: !period.partial
      }]));
      if (history.series.length !== rows.size) throw new Error('De gekoppelde onderdelen zijn tijdens het vergelijken gewijzigd.');
      for (const item of history.series) {
        const row = rows.get(item.key);
        if (!row || row.unit !== item.unit || row.estimated !== item.estimated || !Array.isArray(item.days)) {
          throw new Error('De gegevensbron is tijdens het vergelijken gewijzigd. Probeer het opnieuw.');
        }
        const values = item.days.filter(day => Number.isFinite(day.value));
        if (values.length) row.value = (row.value ?? 0) + values.reduce((sum, day) => sum + day.value, 0);
        if (!item.days.length || item.days.some(day => !day.complete || !Number.isFinite(day.value))) row.complete = false;
      }
    }
    return rows;
  };
  const first = summarize(firstPeriod);
  const second = summarize(secondPeriod);
  if (!first || !second || first.size !== second.size) throw new Error('De gekoppelde onderdelen zijn tijdens het vergelijken gewijzigd.');
  return [...first.values()].map(item => {
    const other = second.get(item.key);
    if (!other || item.unit !== other.unit || item.estimated !== other.estimated) {
      throw new Error('De gegevensbron is tijdens het vergelijken gewijzigd. Probeer het opnieuw.');
    }
    const difference = item.value === null || other.value === null ? null : other.value - item.value;
    return { key: item.key, label: item.label, unit: item.unit, estimated: item.estimated,
      first: item.value, second: other.value, complete: item.complete && other.complete,
      firstComplete: item.complete, secondComplete: other.complete,
      difference, percentage: difference !== null && item.value !== 0 ? difference / item.value * 100 : null };
  });
}
