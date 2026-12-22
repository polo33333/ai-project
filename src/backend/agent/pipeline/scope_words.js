'use strict';

// How the conditions of a query are said in its answer, written by code from the conditions the SQL really has:
//   "Số trạm BTS của nhà mạng Viettel có công nghệ sử dụng 4G là **9.444**."
//   "**Phường Sài Gòn** có **734** kết quả, chia theo …"
// A condition is either whose data it is (a company, a ward, a customer: "của …") or what the records are like
// (a status, a technology, a period: "có …" / "với …"). The compiler tells which from the relationships
// (compiled.scopeInfo), never from a list of names. Definitions and long texts stay a note under the answer.
const fold = value => String(value ?? '').normalize('NFC').toLocaleLowerCase('vi').replace(/\s+/g, ' ').trim();
const lower = text => require('../harness/grounded_reply').lowerFirst(text);
const upper = text => text.charAt(0).toLocaleUpperCase('vi') + text.slice(1);
const MAX_PART = 90, MAX_TOTAL = 170, MAX_PARTS = 4;
const DAY = '\\d{2}/\\d{2}/\\d{4}';
const RANGE = new RegExp(`^(sau )?(${DAY}) – (trước )?(${DAY})$`), ONE_DAY = new RegExp(`^${DAY}$`);
const PART = /^(.+?)( = | chứa | không phải: |: | >= | > | <= | < | trống$| có giá trị$)(.*)$/s;

const dateOf = text => { const [day, month, year] = text.split('/').map(Number); return new Date(Date.UTC(year, month - 1, day)); };
const textOf = date => date.toISOString().slice(0, 10).split('-').reverse().join('/');

// "01/11/2026 – trước 01/12/2026" → "trong tháng 11/2026"; null when the text is not a date range.
function rangeWords(text) {
  const found = String(text).match(RANGE);
  if (!found) return null;
  const [, after, from, before, to] = found;
  if (after || !before) return `${after ? 'sau' : 'từ'} ${from} đến ${before ? 'trước ' : ''}${to}`;
  const start = dateOf(from), end = dateOf(to), last = textOf(new Date(end.getTime() - 86400000));
  if (last === from) return `là ${from}`;
  const months = (end.getUTCFullYear() - start.getUTCFullYear()) * 12 + end.getUTCMonth() - start.getUTCMonth();
  if (start.getUTCDate() === 1 && end.getUTCDate() === 1) {
    const month = start.getUTCMonth(), year = start.getUTCFullYear();
    if (months === 1) return `trong tháng ${month + 1}/${year}`;
    if (months === 3 && month % 3 === 0) return `trong quý ${month / 3 + 1}/${year}`;
    if (months === 12 && month === 0) return `trong năm ${year}`;
  }
  return `từ ${from} đến ${last}`;
}
const rangesWords = text => { const all = String(text).split('; ').map(rangeWords); return all.includes(null) ? null : joined(all); };
const joined = (items, last = 'và') => items.length > 1 ? `${items.slice(0, -1).join(', ')} ${last} ${items.at(-1)}` : items[0] || '';

// One condition → { owner | about, values } or { note } or null when it does not read well in a sentence.
function partOf(text, info) {
  if (info?.note) return { note: text };
  if (!info && /[()]/.test(text)) return null; // maybe a definition: nobody said what it is
  const found = String(text).match(PART);
  if (!found) return null;
  const sign = found[2].trim().replace(/:$/, ''), value = found[3].trim();
  const inside = found[1].match(/^(.*\S)\s*\(([^()]*)\)$/), unit = inside && inside[2].length <= 4 ? inside[2] : '';
  const label = lower(inside ? inside[1] : found[1]);
  const about = words => words.length <= MAX_PART ? { about: words, values: [] } : null;
  if (sign === 'trống') return about(`${label} còn trống`);
  if (sign === 'có giá trị') return about(`${label} đã có dữ liệu`);
  if (['>=', '>', '<=', '<'].includes(sign)) {
    if (ONE_DAY.test(value)) return about(`${label} ${{ '>=': `từ ${value} trở đi`, '>': `sau ${value}`, '<=': `đến ${value}`, '<': `trước ${value}` }[sign]}`);
    const amount = `${Number.isFinite(Number(value)) ? new Intl.NumberFormat('vi-VN', { maximumFractionDigits: 6 }).format(Number(value)) : value}${unit ? ` ${unit}` : ''}`;
    return about(`${label} ${{ '>=': `từ ${amount} trở lên`, '>': `trên ${amount}`, '<=': `từ ${amount} trở xuống`, '<': `dưới ${amount}` }[sign]}`);
  }
  if (sign === 'không phải') return about(`${label} khác ${value}`);
  if (sign === '' && rangesWords(value)) return about(`${label} ${rangesWords(value)}`);
  if (sign === 'chứa') {
    const searched = `chứa “${value.replace(/^"|"$/g, '')}”`;
    // "Tên tuyến chứa …", or a company looked for by its name: many may match, so it never opens a sentence.
    const bare = label.replace(/^tên\s+/i, ''), named = `${bare} có tên ${searched}`;
    const byName = (bare !== label || (info?.owner && info.named)) && named.length <= MAX_PART;
    return byName ? { searched: named, about: bare !== label ? `${label} ${searched}` : named, values: [] } : about(`${label} ${searched}`);
  }
  const values = sign === '' ? info?.values || value.split(', ') : [value];
  // "Phường/xã = Phường Sài Gòn" reads "Phường Sài Gòn"; "Tên doanh nghiệp = X" names the company X.
  const head = word => fold(word).split(/[\s/]/)[0];
  const kind = values.every(item => head(item) === head(label)), named = label.replace(/^tên\s+/i, '');
  const owner = kind || info?.owner || named !== label;
  // "tình trạng hoạt động là Đang hoạt động", "công nghệ sử dụng 4G".
  const words = kind ? joined(values) : owner ? `${named} ${joined(values)}` : `${label} ${values.some(item => /\s/.test(item)) ? 'là ' : ''}${joined(values, 'hoặc')}`;
  return words.length > MAX_PART ? null : { [owner ? 'owner' : 'about']: words, values };
}

// The conditions of one compiled query as words, or null when they are better listed under the answer.
// (part.searched: a condition by part of a name, said "của tuyến có tên chứa …" behind a noun.)
//   subject   "Phường Sài Gòn", to open a sentence ("" when no condition names whose data it is)
//   rest      " với ngày cấp giấy phép trong năm 2025": the other conditions, after the subject was said
//   after(conjunction, label)   " của nhà mạng Viettel có công nghệ sử dụng 4G", right behind a noun; what the
//             noun already says ("Số trạm BTS 4G") is not said twice
//   notes     definitions that belong under the answer
function words(compiled) {
  const parts = compiled.scope.map(text => partOf(String(text), compiled.scopeInfo?.[text]));
  if (!parts.length || parts.includes(null)) return null;
  const said = parts.filter(part => !part.note), notes = parts.filter(part => part.note).map(part => part.note);
  const phrase = (list, conjunction) => {
    const owners = list.map(part => part.owner || part.searched).filter(Boolean), about = list.filter(part => part.about && !part.searched).map(part => part.about);
    return `${owners.length ? ` của ${owners.join(', ')}` : ''}${about.length ? ` ${conjunction} ${joined(about)}` : ''}`;
  };
  if (said.length > MAX_PARTS || phrase(said, 'với').length > MAX_TOTAL) return null;
  const isIn = (value, label) => /\p{L}/u.test(value) && ` ${fold(label).replace(/[^\p{L}\p{N}]+/gu, ' ')} `.includes(` ${fold(value).replace(/[^\p{L}\p{N}]+/gu, ' ').trim()} `);
  return { notes, subject: upper(said.filter(part => part.owner).map(part => part.owner).join(', ')), rest: phrase(said.filter(part => part.about).map(part => ({ about: part.about })), 'với'),
    after: (conjunction, label = '') => phrase(said.filter(part => !(part.values.length && part.values.every(value => isIn(value, label)))), conjunction) };
}

// A condition in a note: only its dates are put in words.
function note(text) {
  const found = String(text).match(/^(.+?): (.+)$/s), dates = found && rangesWords(found[2]);
  return dates ? `${found[1]} ${dates}` : String(text);
}

module.exports = { words, note, rangeWords };
