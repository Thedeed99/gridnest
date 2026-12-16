import { DateTime } from 'luxon';
import { readStatisticsConnection } from './energy-statistics.js';

const HOUR = 3600000;

export function historyRange(month, timeZone, now = new Date()) {
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(month)) throw new Error('Kies een geldige maand.');
  if (typeof timeZone !== 'string' || !timeZone) throw new Error('Home Assistant-tijdzone ontbreekt.');
  const start = DateTime.fromISO(`${month}-01`, { zone: timeZone });
  const current = DateTime.fromJSDate(now, { zone: timeZone });
  if (!start.isValid || !current.isValid || start.year < 1970 || start > current) throw new Error('Kies een geldige maand die niet in de toekomst ligt.');
  return { start, end: start.plus({ months: 1 }), now: current };
}

function historySources(mappings, entities) {
  const byId = new Map(entities.map(entity => [entity.id, entity]));
  const name = id => mappings.knownConsumerNames?.[id]?.trim() || byId.get(id)?.name || id;
  const consumers = mappings.knownSource === 'aggregate'
    ? (mappings.knownConsumption ? [{ id: mappings.knownConsumption, name: 'Bekende verbruikers' }] : [])
    : (mappings.knownConsumers ?? []).map(id => ({ id, name: name(id) }));
  return { consumers, byId };
}

export function summarizeConsumptionHistory({ mappings, entities, metadata, statistics, month, timeZone, now = new Date() }) {
  const { start, end, now: current } = historyRange(month, timeZone, now);
  const { consumers, byId } = historySources(mappings, entities);
  const meta = new Map(metadata.map(item => [item.statistic_id, item]));
  const solarInfo = meta.get(mappings.solarToday);
  const solarUnit = solarInfo?.statistics_unit_of_measurement ?? solarInfo?.unit_of_measurement;
  const solarMeter = Boolean(solarInfo?.has_sum && (solarInfo.unit_class === 'energy' || ['Wh', 'kWh', 'MWh'].includes(solarUnit)));
  const points = new Map(Object.entries(statistics).map(([id, values]) => [id, new Map(
    (Array.isArray(values) ? values : []).filter(point => Number.isFinite(point.start)).map(point => [point.start, point])
  )]));
  const power = (id, at, signed = false) => {
    if (!id) return null;
    const info = meta.get(id);
    const unit = info?.statistics_unit_of_measurement ?? info?.unit_of_measurement ?? byId.get(id)?.unit;
    const value = points.get(id)?.get(at)?.mean;
    if (!info?.has_mean || !['W', 'kW'].includes(unit) || !Number.isFinite(value) || (!signed && value < 0)) return null;
    return value / (unit === 'W' ? 1000 : 1);
  };
  const measurement = (id, unit, at) => {
    if (!id) return null;
    const info = meta.get(id);
    const actualUnit = info?.statistics_unit_of_measurement ?? info?.unit_of_measurement ?? byId.get(id)?.unit;
    const value = points.get(id)?.get(at)?.mean;
    return info?.has_mean && actualUnit === unit && Number.isFinite(value) && value >= 0 ? value : null;
  };
  const meter = (id, at, kind) => {
    if (!id) return null;
    const info = meta.get(id);
    const unit = info?.statistics_unit_of_measurement ?? info?.unit_of_measurement;
    const validUnit = kind === 'energy'
      ? info?.unit_class === 'energy' || ['Wh', 'kWh', 'MWh'].includes(unit)
      : info?.unit_class === 'volume' || ['m³', 'm3', 'L', 'gal', 'ft³'].includes(unit);
    const value = points.get(id)?.get(at)?.change;
    return info?.has_sum && validUnit && Number.isFinite(value) && value >= 0 ? value : null;
  };
  const total = at => {
    if (mappings.totalConsumption) return power(mappings.totalConsumption, at);
    const solar = power(mappings.solar, at);
    let net;
    if (mappings.gridMode === 'signed') {
      const signed = power(mappings.gridPower, at, true);
      net = signed === null ? null : signed * (mappings.gridDirection === 'positive-export' ? -1 : 1);
    } else {
      const imported = power(mappings.gridImport, at);
      const exported = power(mappings.gridExport, at);
      net = imported === null || exported === null ? null : imported - exported;
    }
    let battery = null;
    if (mappings.batteryMode === 'none') battery = 0;
    if (mappings.batteryMode === 'measured') {
      const value = power(mappings.batteryPower, at, true);
      battery = value === null ? null : value * (mappings.batteryDirection === 'positive-discharge' ? -1 : 1);
    }
    if ([solar, net, battery].some(value => value === null)) return null;
    const value = solar + net - battery;
    return value >= 0 ? value : null;
  };
  const known = at => {
    if (!consumers.length) return null;
    const values = consumers.map(consumer => power(consumer.id, at));
    return values.some(value => value === null) ? null : values.reduce((sum, value) => sum + value, 0);
  };
  const definitions = [
    { key: 'known', label: 'Bekende verbruikers', unit: 'kWh', estimated: true, read: known },
    ...consumers.filter(() => mappings.knownSource !== 'aggregate').map(consumer => ({
      key: `consumer:${consumer.id}`, label: consumer.name, unit: 'kWh', estimated: true, read: at => power(consumer.id, at)
    })),
    ...[1, 2, 3].filter(phase => ['Power', 'Current', 'Voltage'].some(kind => mappings[`phase${phase}${kind}`])).map(phase => ({
      key: `phase:${phase}`, label: `Fase L${phase}`, unit: 'kWh', estimated: true,
      phase,
      read: at => power(mappings[`phase${phase}Power`], at)
    })),
    { key: 'unknown', label: 'Onbekend / niet toegewezen', unit: 'kWh', estimated: true, read: at => {
      const household = total(at);
      const measured = known(at);
      return household === null || measured === null || measured > household ? null : household - measured;
    } },
    { key: 'solar', label: 'Zonnestroom', unit: 'kWh', estimated: !solarMeter, read: at =>
      solarMeter ? meter(mappings.solarToday, at, 'energy') : power(mappings.solar, at) },
    { key: 'gas', label: 'Gas', unit: 'm³', estimated: false, read: at => meter(mappings.gasConsumption, at, 'volume') },
    { key: 'water', label: 'Water', unit: 'm³', estimated: false, read: at => meter(mappings.waterConsumption, at, 'volume') }
  ];
  const series = definitions.map(({ read, phase, ...definition }) => ({
    ...definition, days: [],
    ...(phase ? { measurements: ['Current', 'Voltage'].map(kind => ({
      key: kind.toLowerCase(), label: kind === 'Current' ? 'Stroomsterkte' : 'Spanning',
      unit: kind === 'Current' ? 'A' : 'V', configured: Boolean(mappings[`phase${phase}${kind}`]), days: []
    })) } : {})
  }));
  for (let day = start; day < end && day <= current; day = day.plus({ days: 1 })) {
    const dayEnd = day.plus({ days: 1 });
    const hours = [];
    for (let at = day.toMillis(); at + HOUR <= Math.min(dayEnd.toMillis(), current.toMillis()); at += HOUR) hours.push(at);
    definitions.forEach((definition, index) => {
      const hourly = hours.map(at => ({
        at: DateTime.fromMillis(at, { zone: timeZone }).toISO(),
        value: definition.read(at)
      }));
      const values = hourly.map(point => point.value).filter(value => value !== null);
      series[index].days.push({
        date: day.toISODate(),
        value: values.length ? values.reduce((sum, value) => sum + value, 0) : null,
        complete: dayEnd <= current && hours.length > 0 && values.length === hours.length,
        hours: values.length, expectedHours: hours.length, hourly
      });
      if (definition.phase) {
        for (const [measurementIndex, kind] of ['Current', 'Voltage'].entries()) {
          const target = series[index].measurements[measurementIndex];
          const hourlyReadings = hours.map(at => ({
            at: DateTime.fromMillis(at, { zone: timeZone }).toISO(),
            value: measurement(mappings[`phase${definition.phase}${kind}`], target.unit, at)
          }));
          const readings = hourlyReadings.map(point => point.value).filter(value => value !== null);
          target.days.push({
            date: day.toISODate(),
            value: readings.length ? readings.reduce((sum, value) => sum + value, 0) / readings.length : null,
            complete: dayEnd <= current && hours.length > 0 && readings.length === hours.length,
            hours: readings.length, expectedHours: hours.length, hourly: hourlyReadings
          });
        }
      }
    });
  }
  return { month, timeZone, series };
}

export async function readConsumptionHistory(env, config, entities, month, now = new Date(), Socket = WebSocket) {
  return readStatisticsConnection(env, async call => {
    const haConfig = await call({ type: 'get_config' });
    const range = historyRange(month, haConfig?.time_zone, now);
    const mappings = config.mappings;
    const { consumers } = historySources(mappings, entities);
    const ids = [...new Set([mappings.totalConsumption, mappings.gridPower, mappings.gridImport, mappings.gridExport,
      mappings.solar, mappings.solarToday, mappings.batteryPower,
      mappings.gasConsumption, mappings.waterConsumption, mappings.phase1Power, mappings.phase2Power, mappings.phase3Power,
      mappings.phase1Current, mappings.phase2Current, mappings.phase3Current,
      mappings.phase1Voltage, mappings.phase2Voltage, mappings.phase3Voltage,
      ...consumers.map(item => item.id)].filter(Boolean))];
    if (!ids.length) return summarizeConsumptionHistory({ mappings, entities, metadata: [], statistics: {}, month, timeZone: haConfig.time_zone, now });
    const metadata = await call({ type: 'recorder/get_statistics_metadata', statistic_ids: ids });
    if (!Array.isArray(metadata)) throw new Error('Ongeldige statistiekmetadata van Home Assistant.');
    const statistics = await call({ type: 'recorder/statistics_during_period', start_time: range.start.toUTC().toISO(),
      end_time: DateTime.min(range.end, range.now).toUTC().toISO(), statistic_ids: ids, period: 'hour',
      units: { energy: 'kWh', volume: 'm³' }, types: ['mean', 'change'] });
    if (!statistics || typeof statistics !== 'object' || Array.isArray(statistics)) throw new Error('Ongeldige verbruikshistorie van Home Assistant.');
    return summarizeConsumptionHistory({ mappings, entities, metadata, statistics, month, timeZone: haConfig.time_zone, now });
  }, Socket);
}

export function demoConsumptionHistory(config, entities, month, now = new Date()) {
  const timeZone = 'Europe/Amsterdam';
  const range = historyRange(month, timeZone, now);
  const metadata = [];
  const statistics = {};
  const mappings = config.mappings;
  const { consumers } = historySources(mappings, entities);
  const powerIds = [...new Set([mappings.totalConsumption, mappings.gridPower, mappings.gridImport, mappings.gridExport,
    mappings.solar, mappings.batteryPower, mappings.phase1Power, mappings.phase2Power, mappings.phase3Power,
    ...consumers.map(item => item.id)].filter(Boolean))];
  for (const id of powerIds) {
    metadata.push({ statistic_id: id, has_mean: true, statistics_unit_of_measurement: 'kW' });
    statistics[id] = [];
  }
  const measurementIds = [];
  for (const phase of [1, 2, 3]) {
    for (const [kind, unit] of [['Current', 'A'], ['Voltage', 'V']]) {
      const id = mappings[`phase${phase}${kind}`];
      if (!id || statistics[id]) continue;
      metadata.push({ statistic_id: id, has_mean: true, statistics_unit_of_measurement: unit });
      statistics[id] = [];
      measurementIds.push({ id, unit, phase });
    }
  }
  for (const [id, kind] of [[mappings.solarToday, 'energy'], [mappings.gasConsumption, 'volume'], [mappings.waterConsumption, 'volume']]) {
    if (!id || statistics[id]) continue;
    metadata.push({ statistic_id: id, has_sum: true, unit_class: kind });
    statistics[id] = [];
  }
  const cutoff = range.now.minus({ months: 12 }).startOf('month').toMillis();
  for (let at = range.start.toMillis(); at + HOUR <= Math.min(range.end.toMillis(), range.now.toMillis()); at += HOUR) {
    if (at < cutoff) continue;
    const hour = DateTime.fromMillis(at, { zone: timeZone }).hour;
    for (const [index, id] of powerIds.entries()) {
      const mean = id === mappings.totalConsumption ? 2 : id === mappings.solar ? Math.max(0, 1.5 * Math.sin((hour - 6) * Math.PI / 12))
        : id === mappings.gridPower || id === mappings.gridImport ? 1 : id === mappings.gridExport || id === mappings.batteryPower ? 0 : 0.1 + (index % 4) * 0.05;
      statistics[id].push({ start: at, mean });
    }
    for (const { id, unit, phase } of measurementIds) {
      const mean = unit === 'A' ? 1 + phase + Math.max(0, Math.sin((hour - 6) * Math.PI / 12)) * 2
        : 230 + phase + Math.sin(hour * Math.PI / 12) * 2;
      statistics[id].push({ start: at, mean });
    }
    for (const id of [mappings.solarToday, mappings.gasConsumption, mappings.waterConsumption].filter(Boolean)) {
      if (!powerIds.includes(id)) statistics[id].push({ start: at, change: id === mappings.waterConsumption ? 0.01 : id === mappings.gasConsumption ? 0.04 : Math.max(0, 1.5 * Math.sin((hour - 6) * Math.PI / 12)) });
    }
  }
  return { ...summarizeConsumptionHistory({ mappings, entities, metadata, statistics, month, timeZone, now }), source: 'demo' };
}
