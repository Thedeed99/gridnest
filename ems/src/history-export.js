import { DateTime } from 'luxon';
import writeExcelFile from 'write-excel-file/node';

export class HistoryExportInputError extends Error {}

export function validateExportPeriod(from, to) {
  const valid = value => typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value) &&
    DateTime.fromISO(value, { zone: 'UTC' }).isValid && DateTime.fromISO(value, { zone: 'UTC' }).toISODate() === value;
  if (!valid(from) || !valid(to) || from < '1970-01-01' || from > to) {
    throw new HistoryExportInputError('Kies een geldige begin- en einddatum.');
  }
}

function text(value) {
  return String(value).replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, '');
}

const cell = value => value === null ? null : { value: typeof value === 'string' ? text(value) : value };
const header = (...values) => values.map(value => ({ value, fontWeight: 'bold' }));

export async function createHistoryWorkbook({ from, to, keys, loadMonth, now = new Date() }) {
  validateExportPeriod(from, to);
  if (!Array.isArray(keys) || !keys.length || keys.length > 58 || keys.some(key => typeof key !== 'string') || new Set(keys).size !== keys.length) {
    throw new HistoryExportInputError('Kies minstens één geldig onderdeel.');
  }
  let month = DateTime.fromISO(`${from.slice(0, 7)}-01`, { zone: 'UTC' });
  const finalMonth = to.slice(0, 7);
  let selected;
  let timeZone;
  while (month.toFormat('yyyy-MM') <= finalMonth) {
    const result = await loadMonth(month.toFormat('yyyy-MM'));
    if (!Array.isArray(result?.series) || !result.timeZone) throw new Error('Ongeldige verbruikshistorie ontvangen.');
    if (!selected) {
      timeZone = result.timeZone;
      const current = DateTime.fromJSDate(now, { zone: timeZone });
      if (!current.isValid || to > current.toISODate()) throw new HistoryExportInputError('De einddatum mag niet in de toekomst liggen.');
      selected = keys.map(key => {
        const series = result.series.find(item => item.key === key);
        if (!series) throw new HistoryExportInputError('Een gekozen onderdeel is niet meer beschikbaar. Vernieuw de pagina.');
        return { key, label: series.label, unit: series.unit, estimated: series.estimated, days: [],
          measurements: (series.measurements ?? []).map(item => ({ key: item.key, label: item.label, unit: item.unit, days: [] })) };
      });
    } else if (result.timeZone !== timeZone) throw new Error('De Home Assistant-tijdzone is tijdens de export gewijzigd.');
    for (const target of selected) {
      const source = result.series.find(item => item.key === target.key);
      if (!source || !Array.isArray(source.days) || source.unit !== target.unit || source.estimated !== target.estimated) {
        throw new Error('De gegevensbron is tijdens de export gewijzigd. Probeer het opnieuw.');
      }
      target.days.push(...source.days.filter(day => day.date >= from && day.date <= to));
      for (const measurement of target.measurements) {
        const sourceMeasurement = source.measurements?.find(item => item.key === measurement.key);
        if (!sourceMeasurement || sourceMeasurement.unit !== measurement.unit || !Array.isArray(sourceMeasurement.days)) {
          throw new Error('De fasegegevens zijn tijdens de export gewijzigd. Probeer het opnieuw.');
        }
        measurement.days.push(...sourceMeasurement.days.filter(day => day.date >= from && day.date <= to));
      }
    }
    month = month.plus({ months: 1 });
  }
  const summary = [
    [cell('Gridnest · Verbruikshistorie')],
    [cell('Periode'), cell(from), cell(to)],
    [cell('Tijdzone'), cell(timeZone)],
    [cell('Bekende apparaten zijn onderdeel van bekende verbruikers; tel deze niet dubbel op.')],
    [cell('Lege waarden zijn niet beschikbaar. Onvolledige totalen omvatten alleen beschikbare uren.')],
    [],
    header('Onderdeel', 'Totaal', 'Eenheid', 'Dekking', 'Bron')
  ];
  const sheets = selected.map((series, index) => {
    const values = series.days.filter(day => Number.isFinite(day.value));
    const total = values.length ? values.reduce((sum, day) => sum + day.value, 0) : null;
    const coverage = !values.length ? 'Geen gegevens' : series.days.every(day => day.complete) ? 'Volledig' : 'Onvolledig';
    const source = series.estimated ? 'Schatting uit vermogen' : 'Meterstatistieken';
    summary.push([cell(series.label), cell(total), cell(series.unit), cell(coverage), cell(source)]);
    const rows = [
      [cell(series.label)],
      [cell('Periode'), cell(from), cell(to)],
      [cell('Totaal'), cell(total), cell(series.unit), cell(coverage)],
      [cell('Bron'), cell(source)],
      [],
      header('Datum', 'Waarde', 'Eenheid', 'Dekking', 'Beschikbare uren', 'Afgesloten uren',
        ...series.measurements.flatMap(item => [`${item.label} gemiddeld (${item.unit})`, `Dekking ${item.label.toLowerCase()}`]))
    ];
    for (const day of series.days) {
      const measurements = series.measurements.flatMap(item => {
        const entry = item.days.find(value => value.date === day.date);
        return [cell(entry?.value ?? null), cell(!Number.isFinite(entry?.value) ? 'Geen gegevens' : entry.complete ? 'Volledig' : 'Onvolledig')];
      });
      rows.push([cell(day.date), cell(day.value), cell(series.unit),
        cell(day.value === null ? 'Geen gegevens' : day.complete ? 'Volledig' : 'Onvolledig'), cell(day.hours), cell(day.expectedHours),
        ...measurements]);
    }
    const safeName = text(series.label).replace(/[\\/*?:[\]]/g, ' ').trim();
    const sheet = `${String(index + 1).padStart(2, '0')} ${safeName}`.slice(0, 31).replace(/'+$/g, '');
    return { sheet, data: rows,
      columns: [{ width: 30 }, { width: 18 }, { width: 14 }, { width: 18 }, { width: 20 }, { width: 20 },
        ...series.measurements.flatMap(() => [{ width: 28 }, { width: 24 }])] };
  });
  return writeExcelFile([{ sheet: 'Overzicht', data: summary,
    columns: [{ width: 52 }, { width: 18 }, { width: 18 }, { width: 18 }, { width: 28 }] }, ...sheets]).toBuffer();
}
