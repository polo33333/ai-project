(function(global){
 'use strict';
 const followers=new WeakMap();
 const workflowSubmissions=new WeakMap();
 function beginWorkflowSubmission(node,form,submit,execution){
  if(workflowSubmissions.has(node))return null;
  const controls=[...new Set([...form.querySelectorAll('input,select,textarea,button'),submit])];
  const disabled=controls.map(control=>control.disabled),label=submit.textContent;
  const message=document.createElement('p');message.className='workflow-submit-status';message.setAttribute('role','status');
  message.style.cssText='margin:10px 0 0;font-size:12px;line-height:1.6;color:inherit;';
  message.textContent='Đang gửi thông tin và tiếp tục xử lý…';form.appendChild(message);
  controls.forEach(control=>{control.disabled=true;});submit.textContent='Đang xử lý…';node.setAttribute('aria-busy','true');
  let awaiting=true,revision=execution.revision;
  const state={received(){awaiting=false;},release(){
   if(workflowSubmissions.get(node)!==state)return;
   workflowSubmissions.delete(node);controls.forEach((control,index)=>{control.disabled=disabled[index];});
   submit.textContent=label;message.remove();node.setAttribute('aria-busy','false');
  },hold(next){
   if(next.id!==execution.id)return false;
   if(next.revision<revision||(awaiting&&next.revision<=revision))return true;
   revision=next.revision;
   if(!['READY','QUEUED','RUNNING'].includes(next.status)){state.release();return false;}
   node.dataset.status=next.status;
   const badge=node.querySelector('.wp-execution-status,.kh-workflow-status');if(badge)badge.textContent='Đang xử lý';
   const step=next.steps?.find(item=>item.status==='RUNNING');
   message.textContent=step?.name?`Đang thực hiện: ${step.name}`:'Đã nhận thông tin. Đang tiếp tục xử lý…';
   return true;
  }};
  workflowSubmissions.set(node,state);return state;
 }
 function holdWorkflowUpdate(node,execution){return workflowSubmissions.get(node)?.hold(execution)||false;}
 const reducedMotion=()=>Boolean(global.matchMedia?.('(prefers-reduced-motion: reduce)').matches);
 // The next screen frame. Frames stop in a hidden tab, so a timer stands by and nothing waits forever.
 function nextFrame(fn){
  let frame=null,timer=null;
  const cancel=()=>{if(timer!==null)clearTimeout(timer);if(frame!==null)global.cancelAnimationFrame(frame);timer=frame=null;};
  if(typeof global.requestAnimationFrame==='function')frame=global.requestAnimationFrame(()=>{frame=null;cancel();fn();});
  timer=setTimeout(()=>{timer=null;cancel();fn();},frame===null?24:120);
  return cancel;
 }
 // Keeps a chat at its last line while the answer grows. The view glides instead of jumping line by line,
 // lets go as soon as the reader scrolls up, and follows again when the reader is back at the end.
 function followResponse(scroller){
  if(!scroller)return null;
  const existing=followers.get(scroller);if(existing)return existing;
  const distance=()=>scroller.scrollHeight-scroller.clientHeight-scroller.scrollTop;
  let following=distance()<64,lastTop=scroller.scrollTop,lastHeight=scroller.scrollHeight,cancel=null,lastStep=0;
  const place=top=>{scroller.scrollTop=top;lastTop=scroller.scrollTop;lastHeight=scroller.scrollHeight;};
  const still=()=>Boolean(global.document?.hidden)||reducedMotion();
  function glide(){
   cancel=null;if(!following)return;
   const now=Date.now(),elapsed=Math.max(0,Math.min(34,now-lastStep)),before=scroller.scrollTop,gap=distance();lastStep=now;
   if(gap<=1||still()){place(scroller.scrollHeight);return;}
   // Far away (a conversation just opened, a long table): go near the end first, then glide the last screen.
   place(gap>scroller.clientHeight*2?before+gap-scroller.clientHeight:before+Math.max(1,gap*(1-Math.exp(-elapsed/90))));
   if(scroller.scrollTop!==before)cancel=nextFrame(glide);
  }
  const state={get following(){return following;},
   sync(){if(!following)return;if(still())return place(scroller.scrollHeight);if(!cancel){lastStep=Date.now();cancel=nextFrame(glide);}},
   resume(){following=true;state.sync();},
   jump(){following=true;place(scroller.scrollHeight);},
   release(){following=false;},
   // The finished answer took the place of the typed one: show it from where the reader was, then glide on.
   settle(top){scroller.scrollTop=top;lastTop=scroller.scrollTop;lastHeight=scroller.scrollHeight;state.sync();}};
  scroller.addEventListener('wheel',event=>{if(event.deltaY<0)following=false;},{passive:true});
  let touchY=null;
  scroller.addEventListener('touchstart',event=>{touchY=event.touches[0]?.clientY ?? null;},{passive:true});
  scroller.addEventListener('touchmove',event=>{const y=event.touches[0]?.clientY;if(touchY!==null&&y>touchY)following=false;touchY=y ?? null;},{passive:true});
  scroller.addEventListener('keydown',event=>{if(['ArrowUp','PageUp','Home'].includes(event.key)&&!event.target?.closest?.('input,textarea,select'))following=false;});
  // Opening a details block is reading it: the line just clicked must not slide away.
  scroller.addEventListener('click',event=>{const details=event.target?.closest?.('summary')?.parentElement;if(details&&!details.open)following=false;});
  scroller.addEventListener('scroll',()=>{
   const top=scroller.scrollTop,height=scroller.scrollHeight,left=height-scroller.clientHeight-top;
   // Growing text never moves the view up, and a view that shrank is still at its end: anything else is the reader.
   const up=height>=lastHeight&&top<lastTop-2&&left>2;
   if(up)following=false;else if(left<64&&top>=lastTop)following=true;
   // Small steps up add up until they count.
   if(up||top>lastTop||height<lastHeight||left<=2)lastTop=top;
   lastHeight=height;
  },{passive:true});
  const resize=global.ResizeObserver?new global.ResizeObserver(()=>state.sync()):null,observed=new Set();
  resize?.observe(scroller);
  const observe=()=>{
   const children=new Set(scroller.children);
   for(const child of observed)if(!children.has(child)){resize?.unobserve(child);observed.delete(child);}
   for(const child of children)if(!observed.has(child)){resize?.observe(child);observed.add(child);}
   state.sync();
  };
  const mutation=global.MutationObserver?new global.MutationObserver(observe):null;
  mutation?.observe(scroller,{childList:true,subtree:true,characterData:true,attributes:true});
  observe();followers.set(scroller,state);return state;
 }
 async function read(response,{onProgress,onAnswer}={}){
  if(!response.ok){let message='HTTP '+response.status;try{message=(await response.json()).message||message;}catch{}throw new Error(message);}
  if(!response.headers.get('content-type')?.includes('text/event-stream'))return response.json();
  if(!response.body)throw new Error('Trình duyệt không hỗ trợ streaming response.');
  const reader=response.body.getReader(),decoder=new TextDecoder();let buffer='';
  try{
   for(;;){
    const {value,done}=await reader.read();buffer+=decoder.decode(value||new Uint8Array(),{stream:!done});
    // Normalize only after both bytes of CRLF have arrived.
    for(;;){
     const lf=buffer.indexOf('\n\n'),cr=buffer.indexOf('\r\n\r\n');
     const boundary=lf<0?cr:cr<0?lf:Math.min(lf,cr);if(boundary<0)break;
     if(boundary>8*1024*1024)throw new Error('Khung trả lời vượt giới hạn.');
     const crlf=buffer.slice(boundary,boundary+4)==='\r\n\r\n',frame=buffer.slice(0,boundary);buffer=buffer.slice(boundary+(crlf?4:2));
     let name='message';const lines=[];
     for(const line of frame.split('\n')){if(line.startsWith('event:'))name=line.slice(6).trim();if(line.startsWith('data:'))lines.push(line.slice(5).trimStart().trimEnd());}
     if(!lines.length)continue;const data=JSON.parse(lines.join('\n'));
     if(name==='error')throw new Error(data.message||'Không thể hoàn tất yêu cầu.');
     if(name==='final'||name==='result'){await onAnswer?.({type:'answer_complete'});return data;}
     if(name==='progress')onProgress?.(data);
     if(['answer_start','answer_delta','answer_reset'].includes(name))onAnswer?.({...data,type:name});
    }
    if(buffer.length>8*1024*1024)throw new Error('Khung trả lời vượt giới hạn.');
    if(done)throw new Error('Stream kết thúc mà không có câu trả lời cuối.');
   }
  }catch(error){onAnswer?.({type:'answer_reset'});throw error;}
  finally{await reader.cancel().catch(()=>{});reader.releaseLock();}
 }
 // Markdown cut in the middle shows its marks (**, |, [) and then changes shape. Hold such a tail back until it is whole.
 function steadyMarkdown(value){
  if((value.match(/^\s*```/gm)||[]).length%2)return value; // inside a code block nothing is a mark
  const at=value.lastIndexOf('\n')+1;let head=value.slice(0,at),line=value.slice(at);
  // A table row, or a line that is only a heading, list or quote mark so far.
  if(/^\s*(?:\|.*|#{1,6}|[-*+_]{1,2}|\d{1,3}[.)]|>|`{1,3})?\s*$/.test(line)){
   line='';
   // A table header alone is a line of pipes; it waits for the divider under it.
   const rows=head.replace(/\n$/,'').split('\n'),row=text=>/^\s*\|/.test(text||'');
   if(row(rows.at(-1))&&!row(rows.at(-2)))head=rows.slice(0,-1).join('\n');
  }else{
   line=line.replace(/\[[^\]\n]{0,80}(?:\]\([^)\n]*)?$/,'');
   for(const mark of ['**','`'])if(line.split(mark).length%2===0){
    const open=line.lastIndexOf(mark);
    line=line.slice(open+mark.length).trim()?line.trimEnd()+mark:line.slice(0,open);
   }
  }
  return (head+line).trimEnd();
 }
 // Give `live` the content of `fresh`, touching only what differs: text already shown is not rebuilt, so a selection
 // or a table scrolled sideways stays as it is and a long answer costs little per step. New parts fade in.
 function patch(live,fresh){
  const next=[...fresh.childNodes];
  next.forEach((item,index)=>{
   const old=live.childNodes[index];
   if(!old){live.append(item);if(item.nodeType===1)item.animate?.([{opacity:0},{opacity:1}],{duration:180,easing:'ease-out'});return;}
   if(old.isEqualNode(item))return;
   if(old.nodeName!==item.nodeName){old.replaceWith(item);return;}
   if(old.nodeType!==1){old.data=item.data;return;}
   for(const {name} of [...old.attributes])if(!item.hasAttribute(name))old.removeAttribute(name);
   for(const {name,value} of [...item.attributes])if(old.getAttribute(name)!==value)old.setAttribute(name,value);
   patch(old,item);
  });
  while(live.childNodes.length>next.length)live.lastChild.remove();
 }
 // The line that names the current step, typed out. Steps can arrive 20 ms apart, and starting over on each one
 // made the line blink: a label is always typed to its end and stays long enough to read, and of the steps that
 // come meanwhile only the latest is typed next.
 function createStatusLine(element,{holdMs=700,typeMs=300,onShow}={}){
  let current=element.textContent||'',target=current,readyAt=current?Date.now()+holdMs:0,timer=null,disposed=false;
  const stop=()=>{if(timer!==null)clearTimeout(timer);timer=null;};
  const later=ms=>{timer=setTimeout(()=>{timer=null;begin();},ms);};
  function begin(){
   if(current===target)return;
   stop();current=target;onShow?.(current);
   const points=Array.from(current),startedAt=Date.now(),duration=Math.min(typeMs,points.length*12);
   (function type(){
    timer=null;
    // Pace by the clock: a slow page types in larger steps, not for longer.
    const whole=global.document?.hidden||reducedMotion(),count=whole?points.length:Math.min(points.length,Math.max(2,Math.ceil(points.length*(Date.now()-startedAt)/duration)));
    element.textContent=points.slice(0,count).join('');
    if(count<points.length){timer=setTimeout(type,24);return;}
    readyAt=Date.now()+holdMs;
    if(target!==current)later(holdMs);
   })();
  }
  return {show(label){
   const next=String(label ?? '');if(disposed||next===target)return;
   target=next;
   const wait=readyAt-Date.now();
   if(global.document?.hidden||timer===null&&wait<=0)begin();
   else if(timer===null)later(wait);
  },clear(){stop();current=target='';readyAt=0;element.textContent='';},
  dispose(){disposed=true;stop();}};
 }
 // Types an answer out at reading speed, whole words at a time. Every chat uses the same pace.
 function createPreview(host,{renderMarkdown,charactersPerSecond=400,finishDurationMs=4000}={}){
  const rich=typeof renderMarkdown==='function',tables='.chat-markdown-table-wrap,.kh-embed-table-wrap';
  let id=null,seq=0,text='',typed=0,painted=null,node=null,cancel=null,disposed=false,live=false,finishing=false,deadline=null,finishResolve=null,lastPaint=null;
  function settle(){finishResolve?.();finishResolve=null;deadline=null;}
  function clear(){cancel?.();cancel=null;lastPaint=null;settle();node?.remove();node=null;text='';typed=0;painted=null;finishing=false;id=null;seq=0;host.classList.remove('has-answer-preview');}
  function schedule(wait=0){
   if(cancel)return;
   lastPaint??=Date.now();
   if(wait){const timer=setTimeout(paint,wait);cancel=()=>clearTimeout(timer);}else cancel=nextFrame(paint);
  }
  // The last whole word before `end`; a word longer than 24 characters (a link) may show in parts.
  function wordEnd(end){
   if(end>=text.length)return text.length;
   let cut=end;while(cut>0&&end-cut<24&&!/\s/.test(text[cut])&&!/\s/.test(text[cut-1]))cut--;
   if(end-cut<24)return cut;
   // Do not split a UTF-16 surrogate pair between paints.
   return /[\uD800-\uDBFF]/.test(text[end-1])?end+1:end;
  }
  function render(visible){
   if(!rich){node.textContent=visible;return;}
   const fresh=document.createElement('div');fresh.innerHTML=renderMarkdown(visible);
   // Columns only get wider while rows arrive.
   const widths=[...node.querySelectorAll(tables)].map(wrapper=>[...wrapper.querySelectorAll('col')].map(col=>parseFloat(col.style.width)||0));
   fresh.querySelectorAll(tables).forEach((wrapper,index)=>{
    const prior=widths[index];if(!prior)return;
    let width=0;wrapper.querySelectorAll('col').forEach((col,column)=>{const size=Math.max(parseFloat(col.style.width)||0,prior[column]||0);col.style.width=size+'px';width+=size;});
    if(width)wrapper.querySelector('table')?.style.setProperty('--chat-table-width',width+'px');
   });
   if(node.childNodes)patch(node,fresh);else node.innerHTML=fresh.innerHTML;
  }
  function paint(){
   cancel=null;if(disposed||!node)return;
   const scroller=host.closest('#page-chat-messages-container,#chat-messages-container,.kh-embed-messages'),follower=scroller&&followers.get(scroller);
   const atEnd=scroller&&!follower&&scroller.scrollHeight-scroller.clientHeight-scroller.scrollTop<64;
   // Pace by the clock, not by the number of paints: rendering a long answer takes longer than one
   // frame, and counting frames then showed little for seconds and the rest in one block at the deadline.
   const now=Date.now(),elapsed=Math.max(0,Math.min(1000,now-lastPaint)),rest=text.length-typed;lastPaint=now;
   // Text still arriving: slow down as the reserve runs out, so uneven chunks read as one flow instead of stop and go.
   const pace=finishing?charactersPerSecond:Math.min(charactersPerSecond,Math.max(40,rest/.3));
   // Finishing: what is left is spread evenly over the time that remains, never slower than typing speed.
   const due=deadline===null?0:deadline<=now?rest:rest*elapsed/(deadline-now+elapsed);
   typed=!live||document.hidden||reducedMotion()?text.length:Math.min(text.length,typed+Math.max(pace*elapsed/1000,due));
   const done=typed>=text.length,cut=text.slice(0,wordEnd(Math.floor(typed)));
   const visible=!rich||done&&(finishing||!live)?cut:steadyMarkdown(cut);
   if(visible!==painted){render(visible);painted=visible;}
   if(follower)follower.sync();else if(atEnd)scroller.scrollTop=scroller.scrollHeight;
   // A slow paint leaves the browser twice its own time for scrolling and typing.
   const cost=Date.now()-now;
   if(!done)schedule(cost>10?cost*2:0);else{lastPaint=null;settle();}
  }
  return {update(event){
   if(disposed)return;
   if(event.type==='answer_complete'){
    if(!node)return;finishing=true;
    if(typed>=text.length&&painted===text)return;
    deadline=Date.now()+finishDurationMs;schedule();return new Promise(resolve=>{finishResolve=resolve;});
   }
   if(event.type==='answer_reset'){if(!event.id||id===event.id)clear();return;}
   if(event.type==='answer_start'){
    const height=host.offsetHeight||0;clear();id=event.id;live=event.verified===false||event.animate===true;node=document.createElement('div');node.className='chat-answer-preview';node.style.cssText=`white-space:${rich?'normal':'pre-wrap'};overflow-wrap:anywhere;`;
    node.setAttribute('aria-label','Câu trả lời đang được tạo');host.append(node);host.classList.add('has-answer-preview');
    // The first words take the room of the progress card, so the page does not drop and rise again.
    if(height>host.offsetHeight)node.style.minHeight=node.offsetHeight+height-host.offsetHeight+'px';
    return;
   }
   if(event.type!=='answer_delta'||event.id!==id||!Number.isInteger(event.seq)||event.seq!==seq+1||typeof event.delta!=='string')return;
   if(text.length+event.delta.length>256000)return;
   seq=event.seq;text+=event.delta;
   schedule();
  },dispose(){disposed=true;clear();}};
 }
 // A reply that came in one piece is typed out like a streamed one. The caller then puts the finished answer in place.
 async function reveal(host,text,options){
  const preview=createPreview(host,options);
  preview.update({type:'answer_start',id:'whole',verified:true,animate:true});
  preview.update({type:'answer_delta',id:'whole',seq:1,delta:String(text ?? '')});
  await preview.update({type:'answer_complete'});
  return preview;
 }
 global.ChatStream={read,createPreview,createStatusLine,reveal,followResponse,beginWorkflowSubmission,holdWorkflowUpdate};
})(window);
