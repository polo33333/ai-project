'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const filter=require('../src/backend/services/chat_history_filter');
const reader=require('../src/backend/services/audit_reader');
const exporter=require('../src/backend/services/chat_export');
// Newest first, as the audit list returns them.
const list=[
  {id:'n1',timestamp:'10:00:00 29/10/2026',status:'SUCCESS',question:'Tồn kho hôm nay',modelName:'gemini-flash',requestPayload:{endpoint:'/api/intelligent-core/chat/stream',account:{id:'u1',username:'lan',name:'Nguyễn Lan'}}},
  {id:'e1',timestamp:'09:05:01 28/10/2026',status:'ERROR',question:'Doanh thu tháng',errorReason:'Timeout',requestPayload:{endpoint:'/api/embed/chat',embedId:'w1',sessionId:'embed_abc_vcatggmg'}},
  {id:'p1',timestamp:'23:59:59 27/10/2026',status:'SUCCESS',question:'Doanh thu quý',feedback:'dislike',requestPayload:{endpoint:'/api/chat/attachments'}},
  {id:'p2',timestamp:'08:00:00 1/10/2026',status:'SUCCESS',question:'Hợp đồng',feedback:'like',requestPayload:{endpoint:'/api/intelligent-core/chat'}},
  {id:'a1',timestamp:'',status:'PARTIAL',question:'API',requestPayload:{endpoint:'/api/v1/chat/completions'}}
];
const ids=result=>result.items.map(item=>item.id);
const query=text=>filter.fromQuery(new URLSearchParams(text));

test('query string becomes the shared filter criteria',()=>{
  assert.deepEqual(query('channel=embed&issues=1&limit=100&from=2026-10-01&to=2026-10-28&q=%20doanh%20thu&anchor=n1&format=csv'),
    {channel:'embed',issuesOnly:true,limit:'100',from:'2026-10-01',to:'2026-10-28',query:' doanh thu',anchor:'n1'});
  assert.deepEqual(query(''),{channel:'all',issuesOnly:false,limit:'',from:'',to:'',query:'',anchor:''});
});

test('channel, issues, dates and limit combine; matched counts rows before the limit',()=>{
  assert.deepEqual(ids(filter.apply(list,query(''))),['n1','e1','p1','p2','a1']);
  assert.deepEqual(ids(filter.apply(list,query('channel=page'))),['n1','p1','p2']);
  assert.deepEqual(ids(filter.apply(list,query('channel=embed'))),['e1']);
  assert.deepEqual(ids(filter.apply(list,query('issues=1'))),['e1','p1','a1']);
  assert.deepEqual(ids(filter.apply(list,query('from=2026-10-27&to=2026-10-28'))),['e1','p1']);
  const limited=filter.apply(list,query('channel=page&limit=2'));
  assert.deepEqual(ids(limited),['n1','p1']);assert.equal(limited.matched,3);
  assert.throws(()=>filter.apply(list,query('channel=sms')),error=>error.statusCode===400);
  assert.throws(()=>filter.apply(list,query('from=2026-10-28&to=2026-10-01')),error=>error.statusCode===400);
});

test('search ignores accents and case and finds the labels the table shows',()=>{
  assert.deepEqual(ids(filter.apply(list,query('q=doanh thu'))),['e1','p1']);
  assert.deepEqual(ids(filter.apply(list,query('q=DOANH quý'))),['p1']);
  assert.deepEqual(ids(filter.apply(list,query('q=nguyen lan'))),['n1']);
  assert.deepEqual(ids(filter.apply(list,query('q=@lan'))),['n1']);
  assert.deepEqual(ids(filter.apply(list,query('q=khách vcatggmg'))),['e1']);
  assert.deepEqual(ids(filter.apply(list,query('q=embed chat'))),['e1']);
  assert.deepEqual(ids(filter.apply(list,query('q=openai api'))),['a1']);
  assert.deepEqual(ids(filter.apply(list,query('q=không thích'))),['p1']);
  assert.deepEqual(ids(filter.apply(list,query('q=lỗi'))),['e1']);
  assert.deepEqual(ids(filter.apply(list,query('q=gemini'))),['n1']);
  assert.deepEqual(ids(filter.apply(list,query('q=doanh&issues=1&channel=page'))),['p1']);
  assert.throws(()=>filter.apply(list,query('q='+'x'.repeat(201))),error=>error.statusCode===400);
});

test('anchor skips runs logged after the table was loaded and is reported back',()=>{
  const fresh=filter.apply(list,query('limit=2'));
  assert.equal(fresh.anchor,'n1');
  const later=[{id:'new',timestamp:'11:00:00 29/10/2026',status:'ERROR',question:'Mới',requestPayload:{endpoint:'/api/embed/chat'}},...list];
  assert.deepEqual(ids(filter.apply(later,query('limit=2&anchor=n1'))),ids(fresh));
  assert.equal(filter.apply(later,query('anchor=n1')).anchor,'n1');
  // An anchor that no longer exists keeps the whole list.
  assert.deepEqual(ids(filter.apply(later,query('limit=1&anchor=gone'))),['new']);
});

test('export writes exactly the rows the table shows for the same filters',async t=>{
  let current=list;
  t.mock.method(reader,'list',async()=>current.map(item=>structuredClone(item)));
  t.mock.method(reader,'records',async wanted=>current.filter(item=>wanted.includes(item.id)).reverse().map(item=>({...structuredClone(item),replyText:'ok'})));
  const account={id:'admin',role:'admin'};
  for(const text of ['','channel=page','issues=1','q=doanh thu','q=doanh&channel=page&limit=1','from=2026-10-28','q=không có gì']) {
    const shown=ids(filter.apply(await reader.list(account),query(text)));
    assert.deepEqual((await exporter.runs(account,query(text))).map(run=>run.id),shown,text);
  }
  const table=filter.apply(await reader.list(account),query('q=doanh'));
  current=[{id:'new',timestamp:'11:00:00 29/10/2026',status:'SUCCESS',question:'Doanh số mới',requestPayload:{endpoint:'/api/embed/chat'}},...list];
  const file=await exporter.build(account,{...query('q=doanh&anchor='+table.anchor),format:'json'});
  const document=JSON.parse(file.body);
  assert.deepEqual(document.runs.map(run=>run.id),ids(table));
  assert.equal(document.query,'doanh');assert.equal(file.count,2);
  assert.match(file.name,/^chat-all-tim-\d{14}\.json$/);
});
