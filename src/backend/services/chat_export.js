'use strict';
// Chat run export for error analysis: full JSON records or a flat CSV summary per channel.
const reader=require('./audit_reader');
const {toCsv}=require('../utils/export_safety');
const filter=require('./chat_history_filter');
const {CHANNELS,MAX_RUNS,channelOf,isIssue,dayOf}=filter;
const invalid=message=>Object.assign(new Error(message),{statusCode:400});
// Same filters as the history table (see chat_history_filter), then each picked run is read in full.
async function runs(account,criteria={}) {
  const picked=filter.apply(await reader.list(account),criteria).items;
  const feedback=new Map(picked.map(item=>[item.id,item.feedback||null]));
  const records=new Map((await reader.records(picked.map(item=>item.id))).map(item=>[item.id,item]));
  // List order is newest first; records come back in storage order, so keep the list's order.
  return picked.filter(item=>records.has(item.id)).map(item=>{
    const record=records.get(item.id);
    return {...record,channel:channelOf(record),feedback:feedback.get(item.id)};
  });
}
function row(run) {
  const p=run.requestPayload||{},usage=p.tokenUsage||{};
  return {
    'Mã lượt':run.id,'Thời gian':run.timestamp,'Kênh':CHANNELS[run.channel]||'Khác','Trạng thái':run.status,
    'Đánh giá':run.feedback==='like'?'Thích':run.feedback==='dislike'?'Không thích':'','Câu hỏi':run.question,
    'Lỗi':run.errorReason,'Mã lỗi':p.errorCode||'','Câu trả lời':run.replyText,'SQL':run.sqlQuery,
    'Model':run.modelName,'Nhà cung cấp':run.providerName,'Độ trễ (ms)':run.latencyMs,
    'Token vào':usage.inputTokens??'','Token ra':usage.outputTokens??'','Tổng token':usage.totalTokens??'',
    'Số lần gọi công cụ':Array.isArray(p.toolCalls)?p.toolCalls.length:'','Chế độ xử lý':p.executionMode||'',
    'Phiên':p.sessionId||'','Widget':p.embedId||'','Trang nhúng':p.origin||'','Endpoint':p.endpoint||''
  };
}
async function build(account,{format='json',...criteria}={}) {
  if(!['json','csv'].includes(format))throw invalid('Định dạng xuất không hợp lệ.');
  const {channel='all',issuesOnly=false,from='',to='',query=''}=criteria;
  const list=await runs(account,criteria);
  const period=from||to?`-${(from||'dau').replace(/-/g,'')}_${(to||'nay').replace(/-/g,'')}`:'';
  const name=`chat-${channel}${issuesOnly?'-loi':''}${query.trim()?'-tim':''}${period}-${new Date().toISOString().slice(0,19).replace(/[-:T]/g,'')}.${format}`;
  // An empty export still carries the header row so the file opens with its columns.
  if(format==='csv')return {name,count:list.length,contentType:'text/csv; charset=UTF-8',body:list.length?toCsv(list.map(row)):'﻿'+Object.keys(row({})).map(key=>`"${key}"`).join(',')};
  const document={exportedAt:new Date().toISOString(),channel,channelLabel:CHANNELS[channel],issuesOnly,from:from||null,to:to||null,query:query.trim()||null,count:list.length,runs:list};
  return {name,count:list.length,contentType:'application/json; charset=UTF-8',body:JSON.stringify(document,null,2)};
}
module.exports={CHANNELS,MAX_RUNS,channelOf,isIssue,dayOf,runs,row,build};
