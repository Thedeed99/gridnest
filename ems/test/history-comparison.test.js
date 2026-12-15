import test from 'node:test';
import assert from 'node:assert/strict';
import { DateTime } from 'luxon';
import { compareHistoryPeriods, comparisonPeriod } from '../web/history-comparison.js';

const now = DateTime.fromISO('2026-03-15', { zone: 'Europe/Amsterdam' });
const period = (year, month) => comparisonPeriod(year, month, now);
const history = (value, complete = true, unit = 'kWh') => ({ series: [
  { key: 'known', label: 'Bekend', unit, estimated: true, days: [{ value, complete }] }
] });

test('vergelijking ondersteunt maanden en jaren, ook een onvoltooid jaar', () => {
  assert.deepEqual(period('2025', '01').months, ['2025-01']);
  assert.equal(period('2025', 'year').months.length, 12);
  assert.equal(period('2026', 'year').months.length, 3);
  assert.equal(period('2026', 'year').partial, true);
  assert.throws(() => period('2026', '04'));
  assert.throws(() => period('2025', '13'));
});

test('verschillen, percentages en onvolledige of ontbrekende waarden blijven herkenbaar', () => {
  const histories = { '2025-01': history(10), '2026-01': history(15) };
  let [row] = compareHistoryPeriods(period('2025', '01'), period('2026', '01'), histories);
  assert.equal(row.difference, 5);
  assert.equal(row.percentage, 50);
  assert.equal(row.complete, true);
  histories['2026-01'] = history(5, false);
  [row] = compareHistoryPeriods(period('2025', '01'), period('2026', '01'), histories);
  assert.equal(row.difference, -5);
  assert.equal(row.complete, false);
  histories['2025-01'] = history(0);
  [row] = compareHistoryPeriods(period('2025', '01'), period('2026', '01'), histories);
  assert.equal(row.percentage, null);
  histories['2025-01'] = history(null, false);
  [row] = compareHistoryPeriods(period('2025', '01'), period('2026', '01'), histories);
  assert.equal(row.difference, null);
  histories['2025-01'] = history(1, true, 'm³');
  assert.throws(() => compareHistoryPeriods(period('2025', '01'), period('2026', '01'), histories), /gegevensbron/);
});

test('jaartotalen omvatten alle maanden en houden onvolledige data zichtbaar', () => {
  const first = period('2025', 'year');
  const second = period('2026', 'year');
  const histories = Object.fromEntries([...first.months, ...second.months].map(month => [month, history(2)]));
  histories['2025-02'] = history(null, false);
  const [row] = compareHistoryPeriods(first, second, histories);
  assert.equal(row.first, 22);
  assert.equal(row.second, 6);
  assert.equal(row.complete, false);
  assert.equal(row.difference, -16);
});
