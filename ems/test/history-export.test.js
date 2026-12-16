import test from 'node:test';
import assert from 'node:assert/strict';
import { strFromU8, unzipSync } from 'fflate';
import { createHistoryWorkbook, HistoryExportInputError } from '../src/history-export.js';

const daily = (date, value, complete = true) => ({ date, value, complete, hours: value === null ? 0 : 24, expectedHours: 24 });
const response = month => ({
  month, timeZone: 'Europe/Amsterdam',
  series: [
    { key: 'gas', label: 'Gas', unit: 'm³', estimated: false, days: month === '2026-02'
      ? [daily('2026-02-27', 10), daily('2026-02-28', 1)] : [daily('2026-03-01', 2, false), daily('2026-03-02', null), daily('2026-03-03', 20)] },
    { key: 'water', label: 'Water', unit: 'm³', estimated: false, days: [daily(`${month}-01`, 8)] }
  ]
});

test('Excel-export bevat gekozen onderdelen, exacte datumgrenzen en gedeeltelijke totalen', async () => {
  const months = [];
  const buffer = await createHistoryWorkbook({ from: '2026-02-28', to: '2026-03-02', keys: ['gas'],
    now: new Date('2026-03-04T12:00:00Z'), loadMonth: async month => { months.push(month); return response(month); } });
  assert.deepEqual(months, ['2026-02', '2026-03']);
  const zip = unzipSync(buffer);
  const workbook = strFromU8(zip['xl/workbook.xml']);
  assert.match(workbook, /Overzicht/);
  assert.match(workbook, /01 Gas/);
  assert.doesNotMatch(workbook, /Water/);
  const sheets = Object.keys(zip).filter(name => /^xl\/worksheets\/sheet\d+\.xml$/.test(name));
  assert.equal(sheets.length, 2);
  const sheet = strFromU8(zip['xl/worksheets/sheet2.xml']);
  const shared = strFromU8(zip['xl/sharedStrings.xml']);
  const strings = [...shared.matchAll(/<si><t(?: [^>]*)?>(.*?)<\/t><\/si>/g)].map(match => match[1]);
  const sharedCell = address => strings[Number(sheet.match(new RegExp(`<c r="${address}" t="s"><v>(\\d+)</v></c>`))[1])];
  assert.deepEqual(['A7', 'A8', 'A9'].map(sharedCell), ['2026-02-28', '2026-03-01', '2026-03-02']);
  assert.equal(sharedCell('D8'), 'Onvolledig');
  assert.match(sheet, /<c r="B3"><v>3<\/v><\/c>/);
  assert.doesNotMatch(sheet, /<c r="B9"/);
});

test('Excel-export weigert ongeldige selectie, periode en toekomstige data', async () => {
  const loadMonth = async month => response(month);
  const options = { from: '2026-02-28', to: '2026-03-02', keys: ['gas'], loadMonth, now: new Date('2026-03-04T12:00:00Z') };
  await assert.rejects(createHistoryWorkbook({ ...options, from: '2026-02-30' }), HistoryExportInputError);
  await assert.rejects(createHistoryWorkbook({ ...options, from: '2026-03-03' }), HistoryExportInputError);
  await assert.rejects(createHistoryWorkbook({ ...options, to: '2026-03-05' }), HistoryExportInputError);
  await assert.rejects(createHistoryWorkbook({ ...options, keys: ['removed'] }), HistoryExportInputError);
  await assert.rejects(createHistoryWorkbook({ ...options, keys: ['gas', 'gas'] }), HistoryExportInputError);
  await assert.rejects(createHistoryWorkbook({ ...options, loadMonth: async () => { throw new Error('Home Assistant offline'); } }), /Home Assistant offline/);
});

test('Excel-export ondersteunt alle 58 beschikbare onderdelen inclusief drie fasen', async () => {
  const keys = Array.from({ length: 58 }, (_, index) => `series:${index}`);
  const loadMonth = async month => ({ month, timeZone: 'Europe/Amsterdam', series: keys.map(key => ({
    key, label: key, unit: 'kWh', estimated: true, days: [daily('2026-03-01', 1)]
  })) });
  const buffer = await createHistoryWorkbook({ from: '2026-03-01', to: '2026-03-01', keys, loadMonth,
    now: new Date('2026-03-02T12:00:00Z') });
  assert.equal(Object.keys(unzipSync(buffer)).filter(name => /^xl\/worksheets\/sheet\d+\.xml$/.test(name)).length, 59);
  await assert.rejects(createHistoryWorkbook({ from: '2026-03-01', to: '2026-03-01', keys: [...keys, 'extra'], loadMonth }),
    HistoryExportInputError);
});

test('fase-export bevat daggemiddelden en dekking voor stroomsterkte en spanning', async () => {
  const loadMonth = async month => ({ month, timeZone: 'Europe/Amsterdam', series: [{
    key: 'phase:1', label: 'Fase L1', unit: 'kWh', estimated: true, days: [daily('2026-03-01', 2)],
    measurements: [
      { key: 'current', label: 'Stroomsterkte', unit: 'A', days: [daily('2026-03-01', 4.5, false)] },
      { key: 'voltage', label: 'Spanning', unit: 'V', days: [daily('2026-03-01', 231)] }
    ]
  }] });
  const buffer = await createHistoryWorkbook({ from: '2026-03-01', to: '2026-03-01', keys: ['phase:1'], loadMonth,
    now: new Date('2026-03-02T12:00:00Z') });
  const zip = unzipSync(buffer);
  const sheet = strFromU8(zip['xl/worksheets/sheet2.xml']);
  const strings = strFromU8(zip['xl/sharedStrings.xml']);
  assert.match(strings, /Stroomsterkte gemiddeld \(A\)/);
  assert.match(strings, /Spanning gemiddeld \(V\)/);
  assert.match(sheet, /<c r="G7"><v>4\.5<\/v><\/c>/);
  assert.match(sheet, /<c r="I7"><v>231<\/v><\/c>/);
  assert.match(strings, /Onvolledig/);
});
