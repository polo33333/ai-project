'use strict';

// Admin review of example plans (training/example_review.js): what may be stored, who may store
// it, and that nothing is stored without a run on the source.
const test = require('node:test');
const assert = require('node:assert/strict');
const root = '../src/backend/';
const review = require(`${root}training/example_review`);
const learning = require(`${root}training/feedback_loop`);
const connector = require(`${root}services/sql_connector`);
const dictionary = require(`${root}services/dictionary_service`);
const logger = require(`${root}services/logger_service`);

const column = (columnName, dataType, displayName = '', isPrimaryKey = false) => ({ columnName, dataType, displayName, isPrimaryKey });
const tables = [
  { tableId: 's::T_BTS', tableName: 'T_BTS', schemaName: 'dbo', dbSourceId: 's', isActive: true, semanticModel: { entity: 'Trạm BTS' },
    columns: [column('BTSID', 'INT', 'ID trạm', true), column('BTSCode', 'NVARCHAR', 'Mã trạm'), column('OrganizationID', 'INT', 'ID doanh nghiệp'), column('Height', 'FLOAT', 'Độ cao'), column('StartDate', 'DATETIME', 'Ngày hoạt động')] },
  { tableId: 's::T_Org', tableName: 'T_Org', schemaName: 'dbo', dbSourceId: 's', isActive: true, semanticModel: { entity: 'Doanh nghiệp' },
    columns: [column('OrganizationID', 'INT', 'ID', true), column('MNO', 'NVARCHAR', 'Nhà mạng')] }];
const relations = [{ id: 'r', revision: 1, sourceTable: 'T_BTS', targetTable: 'T_Org', sourceTableId: 's::T_BTS', targetTableId: 's::T_Org', columnPairs: [{ sourceColumn: 'OrganizationID', targetColumn: 'OrganizationID' }], cardinality: 'many-to-one', displayColumn: 'MNO', businessRole: 'Doanh nghiệp' }];
const admin = { id: 'admin', role: 'admin' };
const count = { ref: '*', aggregation: 'COUNT' };
const operator = value => ({ ref: 'T_BTS.OrganizationID->T_Org.MNO', operator: 'eq', value, evidence: value });
const plan = (extra = {}) => ({ kind: 'data', root: 'T_BTS', operation: 'aggregate', measures: [count], ...extra });
// One moment for every turn: a millisecond between two of them would decide the order of equal scores.
const STARTED = new Date().toISOString();
const turn = (id, question, contract, extra = {}) => ({ id, question, replyText: 'Có 3.', timestamp: STARTED, status: 'SUCCESS', modelName: 'm',
  requestPayload: { sessionId: 'session-1', contextSelection: { dbSourceId: 's' }, diagnostics: { v2Contract: contract, completionStatus: 'SUCCESS', steps: extra.steps || [] } }, ...(extra.record || {}) });

function setup(t, { history = [], feedback = [], examples = [], sql = async () => [{ 'Số bản ghi': 3 }] } = {}) {
  const source = { id: 's', dbName: 'TEST', isDefault: true, mode: 'live', learnedExamples: examples }, queries = [];
  let saved = 0;
  const own = { sources: connector.dbSources, history: logger.chatHistory, feedback: logger.chatFeedback };
  connector.dbSources = [source]; logger.chatHistory = history; logger.chatFeedback = feedback;
  t.after(() => { connector.dbSources = own.sources; logger.chatHistory = own.history; logger.chatFeedback = own.feedback; });
  t.mock.method(connector, 'persist', () => { saved++; });
  t.mock.method(connector, 'executeSqlQuery', async text => { queries.push(text); return sql(text); });
  t.mock.method(dictionary, 'getGroupedTables', () => tables);
  t.mock.method(dictionary, 'getGlossary', () => []);
  t.mock.method(require(`${root}services/relationship_service`), 'verifiedRelationships', () => relations);
  return { source, queries, saved: () => saved };
}
const first = async () => (await review.overview('s')).suggestions[0];

test('names and codes become X, relative dates are written out, and the plan follows', async t => {
  setup(t, { history: [turn('1', 'Viettel có bao nhiêu trạm BTS hoạt động hôm qua', plan({ measures: [{ ...count, label: 'Số trạm của Viettel' }],
    filters: [operator('Viettel'), { ref: 'T_BTS.StartDate', operator: 'period', value: '2026-12-21', evidence: 'hôm qua' }] }))] });
  const item = await first();
  assert.equal(item.question, 'X có bao nhiêu trạm BTS hoạt động ngày 21/12/2026');
  assert.ok(item.eligible, item.reason);
  assert.deepEqual(item.plan, ['Đếm Trạm BTS', 'Lọc: Nhà mạng = X; Ngày hoạt động trong 21/12/2026']);
  const { id } = await review.approve({ sourceId: 's', id: item.id, expectedRevision: 0 }, admin);
  const stored = connector.dbSources[0].learnedExamples.find(example => example.id === id);
  assert.doesNotMatch(JSON.stringify(stored), /viettel/i, 'also not in a label');
  assert.deepEqual([stored.approvedBy, stored.sourceAuditId], ['admin', '1']);
});

test('several values, ranges and a value typed differently from the stored one', async t => {
  setup(t, { history: [
    turn('1', 'số trạm BTS của Viettel và Mobifone', plan({ filters: [{ ref: 'T_BTS.OrganizationID->MNO', operator: 'in', values: ['Viettel', 'Mobifone'], evidence: 'Viettel và Mobifone' }] })),
    turn('2', 'liệt kê trạm BTS của vina hoạt động tuần rồi', { kind: 'data', root: 'T_BTS', operation: 'list', filters: [{ ...operator('Vinaphone'), evidence: 'vina', resolvedFrom: 'vina' },
      { ref: 'T_BTS.StartDate', operator: 'gte', value: '2026-12-14', evidence: 'tuần rồi' }, { ref: 'T_BTS.StartDate', operator: 'lt', value: '2026-12-21', evidence: 'tuần rồi' }] })] });
  const { suggestions } = await review.overview('s');
  assert.deepEqual(suggestions.map(item => [item.question, item.eligible]).sort(), [
    ['liệt kê trạm BTS của X hoạt động từ ngày 14/12/2026 đến trước ngày 21/12/2026', true], ['số trạm BTS của X và Y', true]]);
});

test('a real value left in the question is refused, also one the admin types back', async t => {
  const { saved, queries } = setup(t, { history: [turn('1', 'Viettel có bao nhiêu trạm BTS', plan({ filters: [operator('Viettel')] }))] });
  const item = await first(), body = { sourceId: 's', id: item.id, expectedRevision: 0 };
  for (const question of ['X (Viettel) có bao nhiêu trạm BTS', 'X có bao nhiêu trạm BTS mã HCMABC36', 'X có bao nhiêu trạm BTS, mst 0312345670', 'X có bao nhiêu trạm BTS a@b.vn'])
    await assert.rejects(review.approve({ ...body, question, confirmWords: true }, admin), { code: 'EXAMPLE_REAL_VALUES' }, question);
  await assert.rejects(review.approve({ ...body, question: 'X có bao nhiêu trạm BTS ở Nguyễn Huệ' }, admin), { code: 'EXAMPLE_UNKNOWN_WORDS' });
  await assert.rejects(review.approve({ ...body, question: 'có bao nhiêu trạm BTS' }, admin), { code: 'EXAMPLE_WORDS_MISSING' });
  assert.deepEqual([saved(), queries.length], [0, 0]);
});

test('only an admin: approving, rejecting, switching off, exporting and importing', async t => {
  const { saved } = setup(t, { history: [turn('1', 'có bao nhiêu trạm BTS', plan())] });
  const item = await first(), body = { sourceId: 's', id: item.id, expectedRevision: 0 };
  for (const account of [null, { id: 'u', role: 'user', permissions: ['feedback.read'] }]) {
    for (const action of [review.preview, review.approve, review.reject, review.importExamples]) await assert.rejects(action(body, account), { statusCode: 403 });
    assert.throws(() => review.update(body, account), { statusCode: 403 });
    assert.throws(() => review.exportExamples('s', account), { statusCode: 403 });
  }
  const sent = [];
  const call = (method, url, account, payload) => require(`${root}governance/routes`).handle({ method, url }, { writeHead: status => sent.push(status), end() {} }, url.split('?')[0], account, async () => payload);
  await call('GET', '/api/governance/examples', { id: 'u', role: 'user' });
  await call('GET', '/api/governance/examples?sourceId=s', admin);
  await call('GET', '/api/governance/examples/approve', admin);
  await call('POST', '/api/governance/examples/approve', admin, { ...body, expectedRevision: 7 });
  assert.deepEqual(sent, [403, 200, 405, 409]);
  assert.equal(saved(), 0);
});

test('approval always runs the SQL itself; a refused or silent source stores nothing', async t => {
  let down = true;
  const { source, queries } = setup(t, { history: [turn('1', 'có bao nhiêu trạm BTS', plan())], sql: async () => { if (down) throw Object.assign(new Error('10.0.0.1 refused'), { code: 'ETIMEOUT' }); return [{ n: 3 }]; } });
  const item = await first(), body = { sourceId: 's', id: item.id, expectedRevision: 0 };
  await assert.rejects(review.approve(body, admin), error => error.code === 'EXAMPLE_SQL_FAILED' && !/10\.0\.0\.1/.test(error.message));
  assert.deepEqual(source.learnedExamples, []);
  down = false;
  await review.approve(body, admin);
  assert.equal(queries.length, 2);
  assert.ok(queries.every(text => /^SELECT /.test(text)));
  assert.equal((await review.overview('s')).suggestions.length, 0, 'an approved question is no longer suggested');
});

test('duplicates and contradictions are refused, and so is a save over someone else\'s change', async t => {
  const same = { id: 'e1', question: 'có bao nhiêu trạm BTS cao', contract: plan() };
  const { source } = setup(t, { examples: [same], history: [
    turn('1', 'tổng độ cao trạm BTS', plan({ measures: [{ ref: 'T_BTS.Height', aggregation: 'SUM' }] })), turn('2', 'thống kê trạm BTS theo nhà mạng', plan({ groupBy: [{ ref: 'T_BTS.OrganizationID->MNO' }] }))] });
  const { suggestions } = await review.overview('s');
  const height = suggestions.find(item => /độ cao/.test(item.question)), byOperator = suggestions.find(item => /nhà mạng/.test(item.question));
  await assert.rejects(review.approve({ sourceId: 's', id: height.id, question: 'trạm BTS cao có bao nhiêu', expectedRevision: 0 }, admin), error => error.code === 'EXAMPLE_DUPLICATE' && /Mâu thuẫn/.test(error.message));
  await review.approve({ sourceId: 's', id: byOperator.id, expectedRevision: 0 }, admin);
  await assert.rejects(review.approve({ sourceId: 's', id: height.id, expectedRevision: 0 }, admin), { statusCode: 409, code: 'EXAMPLE_REVISION_CONFLICT' });
  assert.equal(source.learnedExamples.length, 2);
  // "4G" and "X" tell questions apart.
  assert.equal(review.shape(plan()) === review.shape(plan({ filters: [operator('X')] })), false);
});

test('a dismissed question stays away, without its name being kept', async t => {
  const { source } = setup(t, { history: [turn('1', 'công ty Hoàng Lan có bao nhiêu trạm BTS', plan({ filters: [operator('Hoàng Lan')] })), turn('2', 'tổng độ cao trạm BTS', plan({ measures: [{ ref: 'T_BTS.Height', aggregation: 'SUM' }] }))] });
  const { suggestions } = await review.overview('s');
  await review.reject({ sourceId: 's', id: suggestions.find(item => /công ty/.test(item.question)).id, expectedRevision: 0 }, admin);
  assert.deepEqual((await review.overview('s')).suggestions.map(item => item.question), ['tổng độ cao trạm BTS']);
  assert.doesNotMatch(JSON.stringify(source.learnedReview), /hoàng|lan\b/i);
  logger.chatHistory = [...logger.chatHistory, turn('3', 'công ty Minh Long có bao nhiêu trạm BTS', plan({ filters: [operator('Minh Long')] }))];
  assert.equal((await review.overview('s')).suggestions.length, 1, 'the same question about another company neither');
});

test('disliked, follow-up, failed and evaluation turns never become an example by themselves', async t => {
  setup(t, { feedback: [{ auditId: '1', rating: 'dislike' }], history: [
    turn('1', 'có bao nhiêu trạm BTS', plan()), turn('2', 'còn Mobifone thì sao', plan({ followup: true, filters: [operator('Mobifone')] })),
    turn('3', 'tổng độ cao trạm BTS', plan({ measures: [{ ref: 'T_BTS.Height', aggregation: 'SUM' }] }), { record: { status: 'ERROR' } }),
    turn('4', 'liệt kê trạm BTS của nó', { kind: 'data', root: 'T_BTS', operation: 'list', filters: [{ ...operator('Viettel'), inherited: true }] }),
    { ...turn('5', 'liệt kê trạm BTS', { kind: 'data', root: 'T_BTS', operation: 'list' }), requestPayload: { ...turn('5', '', { kind: 'data', root: 'T_BTS', operation: 'list' }).requestPayload, sessionId: 'eval-x' } }] });
  const { suggestions } = await review.overview('s');
  assert.equal(suggestions.length, 3);
  assert.deepEqual(suggestions.filter(item => item.eligible), []);
  await assert.rejects(review.approve({ sourceId: 's', id: suggestions.find(item => item.disliked).id, expectedRevision: 0 }, admin), { code: 'EXAMPLE_NOT_ELIGIBLE' });
});

test('repeated questions are one suggestion; a good rating or a repair moves it up', async t => {
  setup(t, { history: [turn('1', 'có bao nhiêu trạm BTS', plan()), turn('2', 'có bn trạm bts', plan()), turn('3', 'ht có bn trạm bts', plan({ measures: [{ ...count, label: 'Tổng' }] })),
    turn('4', 'tổng độ cao trạm BTS', plan({ measures: [{ ref: 'Height', aggregation: 'SUM' }] }), { steps: [{ type: 'V2_CONTRACT_REJECTED' }, { type: 'V2_CONTRACT_REJECTED' }] }),
    turn('5', 'chi tiết trạm AB12345', { kind: 'data', root: 'T_BTS', operation: 'list', filters: [{ ref: 'T_BTS.BTSCode', operator: 'eq', value: 'AB12345', evidence: 'AB12345' }] })] });
  const { suggestions } = await review.overview('s');
  assert.deepEqual(suggestions.map(item => [item.asked, item.repaired]), [[3, 0], [1, 1], [1, 0]]);
  assert.equal(suggestions[2].question, 'chi tiết trạm X');
});

test('an example switched off is not offered to the planner; its use is counted from the log', async t => {
  const steps = ids => [{ type: 'V2_EXAMPLES', ids }];
  const { source } = setup(t, { examples: [{ id: 'e1', question: 'có bao nhiêu trạm BTS', contract: plan() }], feedback: [{ auditId: '3', rating: 'dislike' }], history: [
    turn('1', 'có bao nhiêu trạm BTS', plan(), { steps: steps(['e1']) }), turn('2', 'có bn trạm BTS', plan(), { steps: [...steps(['e1']), { type: 'V2_CONTRACT_REJECTED' }] }), turn('3', 'bao nhiêu trạm BTS', plan(), { steps: steps(['e1']) })] });
  const [example] = (await review.overview('s')).examples;
  assert.deepEqual([example.usage.used, example.usage.repaired, example.usage.disliked, example.works, example.disabled], [3, 1, 1, true, false]);
  assert.equal(learning.sourceExamples('s').length, 1);
  assert.equal(review.update({ sourceId: 's', exampleId: 'e1', action: 'disable', expectedRevision: 0 }, admin).revision, 1);
  assert.deepEqual(learning.sourceExamples('s'), []);
  assert.throws(() => review.update({ sourceId: 's', exampleId: 'e1', action: 'enable', expectedRevision: 0 }, admin), { statusCode: 409 });
  review.update({ sourceId: 's', exampleId: 'e1', action: 'enable', expectedRevision: 1 }, admin);
  assert.deepEqual(learning.sourceExamples('s').map(item => item.id), ['e1']);
  review.update({ sourceId: 's', exampleId: 'e1', action: 'delete', expectedRevision: 2 }, admin);
  assert.deepEqual(source.learnedExamples, []);
});

test('export and import carry examples between servers, each checked again', async t => {
  const good = { id: 'e1', question: 'có bao nhiêu trạm BTS', contract: plan(), approvedBy: 'admin', sourceAuditId: 'a1' };
  const { source } = setup(t, { examples: [good, { id: 'e2', question: 'tổng độ cao', contract: plan({ measures: [{ ref: 'T_BTS.Height', aggregation: 'SUM' }] }), disabled: true }] });
  const file = JSON.parse(JSON.stringify(review.exportExamples('s', admin)));
  assert.deepEqual(file.examples, [{ id: 'e1', question: good.question, contract: good.contract }], 'no account, no audit id, none that is off');
  source.learnedExamples = [];
  file.examples.push({ question: 'trạm BTS của Viettel mã HCMABC36', contract: plan() }, { question: 'có bao nhiêu cột', contract: plan({ root: 'T_Missing' }) },
    { question: 'có bao nhiêu trạm BTS', contract: plan() }, { question: 'xóa trạm BTS', contract: { sql: 'DELETE FROM T_BTS' } });
  const result = await review.importExamples({ sourceId: 's', file, expectedRevision: 0 }, admin);
  assert.equal(result.added, 1);
  assert.equal(result.skipped.length, 4);
  assert.deepEqual(source.learnedExamples.map(item => [item.question, item.approvedBy, item.imported]), [['có bao nhiêu trạm BTS', 'admin', true]]);
  const drafts = { drafts: [{ id: 'd', accept: true, example: { question: 'thống kê trạm BTS theo nhà mạng', contract: plan({ groupBy: [{ ref: 'T_BTS.OrganizationID->MNO' }] }) } }, { id: 'n', accept: null, example: good }] };
  assert.equal((await review.importExamples({ sourceId: 's', file: drafts, expectedRevision: 1 }, admin)).added, 1, 'the file of learn:approve is read too');
  await assert.rejects(review.importExamples({ sourceId: 's', file: { a: 1 }, expectedRevision: 2 }, admin), { code: 'EXAMPLE_FILE_INVALID' });
});

test('the review page is in the sidebar, for accounts that may read feedback', () => {
  const page = require('node:fs').readFileSync(require('node:path').join(__dirname, '../src/frontend/admin-client/index.html'), 'utf8');
  assert.match(page, /<li class="nav-item" id="nav-chat-feedback">/);
  assert.match(require('node:fs').readFileSync(require('node:path').join(__dirname, '../src/frontend/shared/js/app.js'), 'utf8'), /'nav-chat-feedback':'feedback\.read'/);
});

test('the source list of the app does not carry examples', t => {
  setup(t, { examples: [{ id: 'e1', question: 'q', contract: plan() }] });
  assert.equal(connector.getDbSources()[0].learnedExamples, undefined);
  const { requestStores } = require(`${root}storage/request_stores`);
  for (const [method, url] of [['GET', '/api/governance/examples?sourceId=s'], ['POST', '/api/governance/examples/approve']]) {
    const stores = requestStores({ method, url: `/admin${url}`, headers: {} });
    assert.ok(stores.includes('db_sources.json') && !stores.includes('chat_history.json'), url);
  }
});
