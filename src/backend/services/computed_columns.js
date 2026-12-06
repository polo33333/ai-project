'use strict';

// Columns the backend computes from stored ones, declared per table in
// semanticModel.computedColumns: a kind and its source columns, never code or
// SQL. The query selects the source columns; the value is computed here, row
// by row, after the read (agent/pipeline/computed_rows). A value that cannot
// be read gives null, never a guess.
const TEXT = /^(char|varchar|nchar|nvarchar|text|ntext)\b/i;
const NUMBER = /^(tinyint|smallint|int|bigint|decimal|numeric|float|real|money|smallmoney)\b/i;
const EARTH_RADIUS_M = 6371000; // the sphere web maps measure on (Leaflet's L.CRS.Earth)

const KINDS = {
  // Length of a line stored as text "lon,lat lon,lat ..." or "lon lat; lon lat ...":
  // the sum of the great-circle distances between consecutive points.
  polylineLengthKm: { sources: ['line'], types: [TEXT], unit: 'km',
    describe: names => `length in km of the line in ${names[0]}`,
    explain: names => `cộng khoảng cách giữa các điểm liên tiếp trong ${names[0]}` },
  // Great-circle distance between two points given by latitude and longitude
  // columns (numbers, or text holding a number).
  distanceKm: { sources: ['startLatitude', 'startLongitude', 'endLatitude', 'endLongitude'], types: [TEXT, NUMBER], unit: 'km',
    describe: names => `straight-line km from (${names[0]}, ${names[1]}) to (${names[2]}, ${names[3]})`,
    explain: names => `đường thẳng từ (${names[0]}, ${names[1]}) đến (${names[2]}, ${names[3]})` }
};

function meters(lat1, lon1, lat2, lon2) {
  const rad = Math.PI / 180;
  const a = Math.sin((lat2 - lat1) * rad / 2) ** 2 + Math.cos(lat1 * rad) * Math.cos(lat2 * rad) * Math.sin((lon2 - lon1) * rad / 2) ** 2;
  return EARTH_RADIUS_M * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}
const valid = (lat, lon) => Number.isFinite(lat) && Number.isFinite(lon) && Math.abs(lat) <= 90 && Math.abs(lon) <= 180;
const NUMBER_TEXT = /^-?\d+(\.\d+)?$/;
function number(value) {
  if (typeof value === 'number') return value;
  const text = String(value ?? '').replace(/[\s ]+/g, '');
  return NUMBER_TEXT.test(text) ? Number(text) : NaN;
}

// [lon, lat] pairs, or null when the text is not a readable line of two or more points.
function points(value) {
  let text = String(value ?? '').replace(/[\s ]+/g, ' ').trim();
  // Without any comma the points are "lon lat" separated by ";".
  if (!text.includes(',')) text = text.split(';').map(point => point.trim().replace(/ /g, ',')).join(' ');
  const pairs = text.replace(/;/g, ' ').replace(/\s*,\s*/g, ',').trim().split(/\s+/).map(point => point.split(','));
  if (pairs.length < 2 || pairs.some(pair => pair.length !== 2 || !pair.every(part => NUMBER_TEXT.test(part)))) return null;
  const result = pairs.map(pair => pair.map(Number));
  return result.every(([lon, lat]) => valid(lat, lon)) ? result : null;
}

// spec: { kind, columns }; values: the source column values of one row, in order.
function compute(spec, values) {
  if (spec.kind === 'polylineLengthKm') {
    const line = points(values[0]);
    if (!line) return null;
    let total = 0;
    for (let i = 1; i < line.length; i++) total += meters(line[i - 1][1], line[i - 1][0], line[i][1], line[i][0]);
    return total / 1000;
  }
  if (spec.kind === 'distanceKm') {
    if (values.some(value => value === null || value === undefined || value === '')) return null;
    const [lat1, lon1, lat2, lon2] = values.map(number);
    return valid(lat1, lon1) && valid(lat2, lon2) ? meters(lat1, lon1, lat2, lon2) / 1000 : null;
  }
  throw Object.assign(new Error(`computed column kind ${spec.kind}`), { code: 'COMPUTED_KIND_UNKNOWN' });
}

// Checks a table's declared computed columns against its columns; returns an error code or null.
function check(computed = [], table) {
  const byName = new Map(table.columns.map(column => [column.columnName.toLowerCase(), column]));
  const names = computed.map(item => item.name.toLowerCase());
  if (new Set(names).size !== names.length) return 'SEMANTIC_COMPUTED_DUPLICATE';
  for (const item of computed) {
    const kind = KINDS[item.kind];
    if (byName.has(item.name.toLowerCase())) return 'SEMANTIC_COMPUTED_NAME_TAKEN';
    if (item.columns.length !== kind.sources.length) return 'SEMANTIC_COMPUTED_SOURCES';
    if (item.columns.some(name => !kind.types.some(type => type.test(String(byName.get(name.toLowerCase())?.dataType || ''))))) return 'SEMANTIC_COMPUTED_SOURCE_TYPE';
  }
  return null;
}

const names = spec => spec.columns.map(column => column.name || column);
module.exports = { KINDS, compute, check, points,
  describe: spec => KINDS[spec.kind].describe(names(spec)), explain: spec => KINDS[spec.kind].explain(names(spec)), unit: spec => KINDS[spec.kind].unit };
