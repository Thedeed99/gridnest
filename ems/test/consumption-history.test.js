import test from 'node:test';
import assert from 'node:assert/strict';
import { DateTime } from 'luxon';
import { historyRange, summarizeConsumptionHistory, readConsumptionHistory } from '../src/consumption-history.js';
import { emptyMappings } from '../src/home-assistant.js';

const now = new Date('2026-03-30T00:00:00Z');
const start = DateTime.fromISO('2026-03-29', { zone: 'Europe/Amsterdam' }).toMillis();
const mappings = { ...emptyMappings, knownSource: 'individual', knownConsumers: ['sensor.a', 'sensor.b'],
  totalConsumption: 'sensor.home', solarToday: 'sensor.solar_total', solarTodayMode: 'total',
  gasConsumption: 'sensor.gas', waterConsumption: 'sensor.water' };
const entities = [{ id: 'sensor.a', name: 'Koelkast' }, { id: 'sensor.b', name: 'Wasmachine' }];
const metadata = [
  ...['sensor.a', 'sensor.b', 'sensor.home'].map(id => ({ statistic_id: id, has_mean: true, statistics_unit_of_measurement: 'W' })),
  { statistic_id: 'sensor.solar_total', has_sum: true, unit_class: 'energy' },
  ...['sensor.gas', 'sensor.water'].map(id => ({ statistic_id: id, has_sum: true, unit_class: 'volume' }))
];
const statistics = Object.fromEntries(metadata.map(item => [item.statistic_id, Array.from({ length: 23 }, (_, index) => ({
  start: start + index * 3600000, mean: item.statistic_id === 'sensor.home' ? 1000 : 200,
  change: item.statistic_id === 'sensor.gas' ? 0.1 : 0.2
}))]));

test('historie berekent volledige dagen en houdt rekening met zomertijd en ontbrekende uren', () => {
  const result = summarizeConsumptionHistory({ mappings, entities, metadata, statistics, month: '2026-03', timeZone: 'Europe/Amsterdam', now });
  const day = key => result.series.find(item => item.key === key).days.find(item => item.date === '2026-03-29');
  assert.equal(day('known').complete, true);
  assert.equal(day('known').hours, 23);
  assert.ok(Math.abs(day('known').value - 9.2) < 1e-8);
  assert.ok(Math.abs(day('unknown').value - 13.8) < 1e-8);
  assert.ok(Math.abs(day('solar').value - 4.6) < 1e-8);
  assert.ok(Math.abs(day('gas').value - 2.3) < 1e-8);
  assert.equal(result.series.find(item => item.key === 'consumer:sensor.a').label, 'Koelkast');
  const missing = structuredClone(statistics);
  missing['sensor.b'].pop();
  missing['sensor.home'][0].mean = 100;
  const partial = summarizeConsumptionHistory({ mappings, entities, metadata, statistics: missing, month: '2026-03', timeZone: 'Europe/Amsterdam', now });
  const unknown = partial.series.find(item => item.key === 'unknown').days.find(item => item.date === '2026-03-29');
  assert.equal(unknown.complete, false);
  assert.equal(unknown.hours, 21);
  assert.equal(partial.series.find(item => item.key === 'water').days[0].value, null);
});

test('aggregaat wordt niet dubbel geteld en ongeldige maanden en tijdzones worden geweigerd', () => {
  const result = summarizeConsumptionHistory({ mappings: { ...mappings, knownSource: 'aggregate', knownConsumption: 'sensor.a' },
    entities, metadata, statistics, month: '2026-03', timeZone: 'Europe/Amsterdam', now });
  assert.equal(result.series.some(item => item.key.startsWith('consumer:')), false);
  assert.ok(Math.abs(result.series[0].days[28].value - 4.6) < 1e-8);
  assert.throws(() => historyRange('2026-13', 'Europe/Amsterdam', now));
  assert.throws(() => historyRange('2026-04', 'Europe/Amsterdam', now));
  assert.throws(() => historyRange('2026-03', undefined, now));
});

test('historie bevat uurlijkse dagwaarden en kWh-schattingen voor gekoppelde fasen', () => {
  const phaseMappings = { ...mappings, phase1Power: 'sensor.phase1', phase2Power: 'sensor.phase2', phase3Power: 'sensor.phase3' };
  const phaseMetadata = [...metadata, ...[1, 2, 3].map(phase => ({
    statistic_id: `sensor.phase${phase}`, has_mean: true, statistics_unit_of_measurement: 'W'
  }))];
  const phaseStatistics = {
    ...statistics,
    ...Object.fromEntries([1, 2, 3].map(phase => [`sensor.phase${phase}`, Array.from({ length: 23 }, (_, index) => ({
      start: start + index * 3600000, mean: phase * 100
    }))]))
  };
  phaseStatistics['sensor.phase2'].pop();
  const result = summarizeConsumptionHistory({ mappings: phaseMappings, entities, metadata: phaseMetadata, statistics: phaseStatistics,
    month: '2026-03', timeZone: 'Europe/Amsterdam', now });
  const day = series => series.days.find(item => item.date === '2026-03-29');
  for (const [phase, expected] of [[1, 2.3], [2, 4.4], [3, 6.9]]) {
    const series = result.series.find(item => item.key === `phase:${phase}`);
    assert.equal(series.label, `Fase L${phase}`);
    assert.equal(series.estimated, true);
    assert.ok(Math.abs(day(series).value - expected) < 1e-8);
    assert.equal(day(series).complete, phase !== 2);
    assert.equal(day(series).hourly.length, 23);
  }
  assert.equal(day(result.series.find(item => item.key === 'phase:2')).hourly[22].value, null);
});

test('fasehistorie toont daggemiddelden en uurwaarden voor stroomsterkte en spanning, ook zonder vermogenssensor', () => {
  const phaseMappings = { ...mappings, phase1Current: 'sensor.current', phase1Voltage: 'sensor.voltage',
    phase2Current: 'sensor.invalid' };
  const phaseMetadata = [...metadata,
    { statistic_id: 'sensor.current', has_mean: true, statistics_unit_of_measurement: 'A' },
    { statistic_id: 'sensor.voltage', has_mean: true, statistics_unit_of_measurement: 'V' },
    { statistic_id: 'sensor.invalid', has_mean: true, statistics_unit_of_measurement: 'W' }];
  const hourly = value => Array.from({ length: 23 }, (_, index) => ({ start: start + index * 3600000, mean: value(index) }));
  const result = summarizeConsumptionHistory({ mappings: phaseMappings, entities, metadata: phaseMetadata,
    statistics: { ...statistics, 'sensor.current': hourly(index => index === 22 ? null : 4),
      'sensor.voltage': hourly(index => index === 0 ? 220 : 230), 'sensor.invalid': hourly(() => 3) },
    month: '2026-03', timeZone: 'Europe/Amsterdam', now });
  const phase = result.series.find(item => item.key === 'phase:1');
  assert.equal(phase.days[28].value, null);
  const current = phase.measurements.find(item => item.key === 'current').days[28];
  const voltage = phase.measurements.find(item => item.key === 'voltage').days[28];
  assert.equal(current.value, 4);
  assert.equal(current.hours, 22);
  assert.equal(current.complete, false);
  assert.equal(current.hourly[22].value, null);
  assert.ok(Math.abs(voltage.value - (220 + 22 * 230) / 23) < 1e-8);
  assert.equal(voltage.complete, true);
  assert.equal(voltage.hourly.length, 23);
  const second = result.series.find(item => item.key === 'phase:2');
  assert.equal(second.measurements[0].days[28].value, null);
  assert.equal(second.measurements[1].configured, false);
});

test('netbalans en terugval op zonnevermogen gebruiken alleen gelijktijdige geldige meetwaarden', () => {
  const config = { ...mappings, totalConsumption: null, gridMode: 'signed', gridPower: 'sensor.net',
    batteryMode: 'measured', batteryPower: 'sensor.battery', batteryDirection: 'positive-discharge',
    solar: 'sensor.solar_power', solarTodayMode: 'daily' };
  const moreMetadata = [...metadata.filter(item => item.statistic_id !== 'sensor.solar_total'),
    ...['sensor.net', 'sensor.battery', 'sensor.solar_power'].map(id => ({ statistic_id: id, has_mean: true, statistics_unit_of_measurement: 'kW' }))];
  const hourly = value => Array.from({ length: 23 }, (_, index) => ({ start: start + index * 3600000, mean: value }));
  const values = { ...statistics, 'sensor.net': hourly(-1), 'sensor.battery': hourly(0.5), 'sensor.solar_power': hourly(2) };
  const result = summarizeConsumptionHistory({ mappings: config, entities, metadata: moreMetadata, statistics: values,
    month: '2026-03', timeZone: 'Europe/Amsterdam', now });
  const unknown = result.series.find(item => item.key === 'unknown').days[28];
  assert.ok(Math.abs(unknown.value - 25.3) < 1e-8);
  assert.equal(unknown.complete, true);
  assert.equal(result.series.find(item => item.key === 'solar').estimated, true);
  assert.equal(result.series.find(item => item.key === 'solar').days[28].value, 46);
  const fromMeter = summarizeConsumptionHistory({ mappings: config, entities, metadata, statistics,
    month: '2026-03', timeZone: 'Europe/Amsterdam', now });
  assert.equal(fromMeter.series.find(item => item.key === 'solar').estimated, false);
});

test('historie vraagt uitsluitend de gekozen maand en gekoppelde statistieken op', async () => {
  const commands = [];
  class Socket extends EventTarget {
    constructor() { super(); queueMicrotask(() => this.message({ type: 'auth_required' })); }
    message(data) { this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify(data) })); }
    send(payload) {
      const command = JSON.parse(payload);
      commands.push(command);
      if (command.type === 'auth') return queueMicrotask(() => this.message({ type: 'auth_ok' }));
      const results = { get_config: { time_zone: 'Europe/Amsterdam' },
        'recorder/get_statistics_metadata': metadata, 'recorder/statistics_during_period': statistics };
      queueMicrotask(() => this.message({ id: command.id, type: 'result', success: true, result: results[command.type] }));
    }
    close() {}
  }
  const result = await readConsumptionHistory({ SUPERVISOR_TOKEN: 'test-token' }, { mappings }, entities, '2026-03', now, Socket);
  const request = commands.at(-1);
  assert.equal(request.period, 'hour');
  assert.equal(request.start_time, '2026-02-28T23:00:00.000Z');
  assert.equal(request.end_time, now.toISOString());
  assert.deepEqual(request.types, ['mean', 'change']);
  assert.ok(!JSON.stringify(result).includes('test-token'));
});

test('historieverzoek vraagt de gekoppelde fasevermogens op', async () => {
  const commands = [];
  class Socket extends EventTarget {
    constructor() { super(); queueMicrotask(() => this.message({ type: 'auth_required' })); }
    message(data) { this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify(data) })); }
    send(payload) {
      const command = JSON.parse(payload);
      commands.push(command);
      if (command.type === 'auth') return queueMicrotask(() => this.message({ type: 'auth_ok' }));
      const results = { get_config: { time_zone: 'Europe/Amsterdam' }, 'recorder/get_statistics_metadata': metadata,
        'recorder/statistics_during_period': statistics };
      queueMicrotask(() => this.message({ id: command.id, type: 'result', success: true, result: results[command.type] }));
    }
    close() {}
  }
  const phaseMappings = { ...mappings, phase1Power: 'sensor.phase1', phase2Power: 'sensor.phase2', phase3Power: 'sensor.phase3',
    phase1Current: 'sensor.current', phase2Voltage: 'sensor.voltage' };
  await readConsumptionHistory({ SUPERVISOR_TOKEN: 'test-token' }, { mappings: phaseMappings }, entities, '2026-03', now, Socket);
  const request = commands.find(command => command.type === 'recorder/get_statistics_metadata');
  assert.deepEqual(request.statistic_ids.filter(id => id.startsWith('sensor.phase')), ['sensor.phase1', 'sensor.phase2', 'sensor.phase3']);
  assert.ok(request.statistic_ids.includes('sensor.current'));
  assert.ok(request.statistic_ids.includes('sensor.voltage'));
});
