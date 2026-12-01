'use strict';
// One set of filters for the chat history table and its export, so the file holds exactly the rows the table shows.
const CHANNELS={all:'Tất cả kênh',embed:'Embed Chat',page:'Page Chat'};
const MAX_RUNS=5000;
const MAX_QUERY=200;
const invalid=message=>Object.assign(new Error(message),{statusCode:400});
function channelOf(item) {
  const payload=item.requestPayload||{},endpoint=String(payload.endpoint||'');
  if(endpoint==='/api/embed/chat'||payload.embedId)return 'embed';
  if(endpoint.startsWith('/api/intelligent-core/chat')||endpoint==='/api/chat/attachments')return 'page';
  return 'other';
}
const isIssue=item=>String(item.status||'SUCCESS').toUpperCase()!=='SUCCESS'||item.feedback==='dislike';
const pad=value=>String(value).padStart(2,'0');
// Runs store the server's local time as "HH:mm:ss dd/mm/yyyy" (vi-VN); older runs may hold ISO text.
function dayOf(timestamp) {
  const text=String(timestamp||''),local=/(\d{1,2})\/(\d{1,2})\/(\d{4})/.exec(text);
  if(local)return `${local[3]}-${pad(local[2])}-${pad(local[1])}`;
  const date=new Date(text);
  return Number.isNaN(date.getTime())?null:`${date.getFullYear()}-${pad(date.getMonth()+1)}-${pad(date.getDate())}`;
}
function dayRange(from,to) {
  for(const day of [from,to])if(day&&!/^\d{4}-\d{2}-\d{2}$/.test(day))throw invalid('Ngày lọc không hợp lệ.');
  if(from&&to&&from>to)throw invalid('"Từ ngày" phải trước hoặc bằng "Đến ngày".');
  return item=>{
    if(!from&&!to)return true;
    const day=dayOf(item.timestamp);
    return Boolean(day)&&(!from||day>=from)&&(!to||day<=to);
  };
}
// Labels the table shows (source, who asked, status, rating), so a search for what is on screen finds the row.
function sourceLabel(item) {
  const endpoint=String(item.requestPayload?.endpoint||''),channel=channelOf(item);
  if(channel!=='other')return CHANNELS[channel];
  if(endpoint==='/api/v1/chat/completions')return 'OpenAI API';
  return endpoint?'API':'Không xác định';
}
function userLabel(item) {
  const p=item.requestPayload||{};
  if(p.account?.id)return [p.account.name||p.account.id,p.account.username?'@'+p.account.username:'Tài khoản'];
  if(p.visitorIdentity?.verified)return [p.visitorIdentity.name||p.visitorIdentity.subject,p.visitorIdentity.subject||'Đã xác thực'];
  if(channelOf(item)==='embed')return ['Khách'+(p.sessionId?' #'+String(p.sessionId).slice(-8):''),'Chưa xác thực'];
  return ['—','Chưa ghi nhận'];
}
const normalize=value=>String(value??'').normalize('NFD').replace(/[̀-ͯ]/g,'').replace(/[đĐ]/g,'d').toLowerCase();
function searchText(item) {
  const status=String(item.status||'SUCCESS').toUpperCase()==='ERROR'?'Lỗi':'Thành công';
  const rating=item.feedback==='like'?'Thích':item.feedback==='dislike'?'Không thích':'Chưa đánh giá';
  return normalize([JSON.stringify(item),sourceLabel(item),...userLabel(item),status,rating].join(' '));
}
// Reads the filters from a query string; the table and the export send the same parameters.
function fromQuery(params) {
  return {channel:params.get('channel')||'all',issuesOnly:params.get('issues')==='1',limit:params.get('limit')||'',
    from:params.get('from')||'',to:params.get('to')||'',query:params.get('q')||'',anchor:params.get('anchor')||''};
}
// List order is newest first. `anchor` is the newest run when the table was loaded: runs logged after it are
// skipped, so an export matches the table even if new chats arrived in between. Returns the shown runs and
// how many matched before the limit.
function apply(list,{channel='all',issuesOnly=false,limit='',from='',to='',query='',anchor=''}={}) {
  if(!CHANNELS[channel])throw invalid('Kênh chat không hợp lệ.');
  if(String(query).length>MAX_QUERY)throw invalid('Từ khóa tìm kiếm quá dài.');
  const size=Math.min(MAX_RUNS,Math.max(1,Number.parseInt(limit,10)||MAX_RUNS));
  const inRange=dayRange(from||'',to||'');
  const terms=normalize(query).trim().split(/\s+/).filter(Boolean);
  const start=anchor?list.findIndex(item=>item.id===anchor):-1;
  const matched=(start>0?list.slice(start):list).filter(item=>(channel==='all'||channelOf(item)===channel)&&(!issuesOnly||isIssue(item))&&inRange(item)
    &&(!terms.length||(text=>terms.every(term=>text.includes(term)))(searchText(item))));
  return {items:matched.slice(0,size),matched:matched.length,anchor:start>=0?anchor:list[0]?.id||''};
}
module.exports={CHANNELS,MAX_RUNS,channelOf,isIssue,dayOf,sourceLabel,userLabel,searchText,fromQuery,apply};
