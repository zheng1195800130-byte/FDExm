'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path');
const codex=require('../src/core/codex.cjs');
const {Store}=require('../src/core/store.cjs');
const {DailyDesk}=require('../src/core/daily-desk.cjs');
const DATE='2026-10-12';
function fixture(t){
  const base=path.resolve(__dirname,'../.test-tmp');fs.mkdirSync(base,{recursive:true});
  const root=fs.mkdtempSync(path.join(base,'project-day-'));t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  const home=path.join(root,'codex'),cwd=path.join(root,'development'),source=path.join(root,'source');
  fs.mkdirSync(home);fs.mkdirSync(cwd);fs.mkdirSync(source);
  const store=new Store(path.join(root,'data')),p=store.createProject({name:'连续工作',sourceDir:source,devDir:cwd});store.bindCodexThread(p.id,{threadId:'old-chat'});
  const calls=[],reader={readThread:input=>codex.readThread({...input,home}),readProjectDay:input=>codex.readProjectDay({...input,home}),readProjectRange:input=>codex.readProjectRange({...input,home})};
  const service=new DailyDesk({store,reader,now:()=>new Date(`${DATE}T10:00:00Z`),getModel:()=>({config:{enabled:true,provider:'compatible',baseUrl:'http://127.0.0.1:1/v1',model:'fixture'},apiKey:'test-only'}),request:async(_c,_k,messages)=>{
    const input=JSON.parse(messages[1].content);calls.push(input);const sourceIds=input.sources.map(s=>s.id);
    return {overview:{scene:'核对账单',requirements:'接续处理',progress:'完成后续处理',nextAction:'等待验证',blocker:''},items:[{issueKey:'continuous-work',title:'账单核对',cause:'规则调整',action:'接续修改',result:'完成后续处理',status:'待验证',sourceIds}],requirements:[],confirmations:[],reportText:'接续完成账单核对，待验证。',reportIssueKeys:['continuous-work']};
  }});
  const work=(id,text,hour=3,date=DATE)=>{const timestamp=`${date}T${String(hour).padStart(2,'0')}:00:00Z`;return [{type:'event_msg',timestamp,payload:{type:'task_started',turn_id:id}},{type:'event_msg',timestamp,payload:{type:'user_message',message:text}},{type:'event_msg',timestamp,payload:{type:'task_complete',turn_id:id,last_agent_message:`处理结果：${text}`}}];};
  const write=(id,rows,{archived=false,directory=cwd,subagent=false}={})=>{
    const folder=path.join(home,archived?'archived_sessions':'sessions');fs.mkdirSync(folder,{recursive:true});const file=path.join(folder,`rollout-${id}.jsonl`);
    const meta={type:'session_meta',payload:{id,cwd:directory,...(subagent?{source:{subagent:{thread_spawn:{}}}}:{})}};
    fs.writeFileSync(file,[meta,...rows].map(JSON.stringify).join('\n')+'\n');return file;
  };
  return {root,home,cwd,store,p,service,reader,calls,work,write,current:()=>store.getState().projects[0]};
}
test('追加整理跨过漏点的日期，按上海时间分别保存，重开后重复点击不再发送已处理证据',async t=>{
  const f=fixture(t),id=f.p.id;
  f.write('old-chat',[...f.work('outside','超过自动范围',1,'2026-10-05'),...f.work('old','漏整的一天',1,'2026-10-08'),...f.work('late','上海午夜前',15,'2026-10-10')],{archived:true});
  f.write('new-chat',[...f.work('after-midnight','上海午夜后',16,'2026-10-10'),...f.work('today','当天工作')]);
  f.write('other',f.work('unrelated','其他项目',1,'2026-10-11'),{directory:f.cwd+'-other'});
  const result=await f.service.run(id,DATE,'append',{catchUp:true});
  assert.deepEqual(f.calls.map(input=>[input.date,input.sources.map(source=>source.turnId)]),[
    ['2026-10-08',['old']],['2026-10-10',['late']],['2026-10-11',['new-chat:after-midnight']],[DATE,['new-chat:today']],
  ]);
  assert.deepEqual(result.backfill.results.map(row=>row.date),['2026-10-08','2026-10-10','2026-10-11']);
  assert.ok(result.backfill.results.every(row=>row.savedVerified&&row.reportSaved));
  const reopened=new Store(f.store.dataDir).getState().projects[0];
  for(const {date} of f.calls){assert.equal(reopened.dailyHistory[date].length,1);assert.equal(reopened.dailyHistory[date][0].records[0].date,date);assert.equal(reopened.dailyHistory[date][0].report.date,date);}
  assert.equal(reopened.dailyDesk.overviewDate,DATE);
  const repeat=await f.service.run(id,DATE,'append',{catchUp:true});assert.deepEqual(repeat.backfill.results,[]);assert.equal(f.calls.length,4);
  await f.service.run(id,'2026-10-05','append',{recover:true});assert.equal(f.calls.at(-1).date,'2026-10-05');assert.equal(f.current().dailyDesk.overviewDate,DATE);
});
test('历史补整理不混入当期资料或较新的需求，失败日期可重试，人工日报和较新版本保留',async t=>{
  const f=fixture(t),id=f.p.id,missed='2026-10-11';let fail=true;
  f.write('old-chat',f.work('today','当天工作'));
  const reply=f.service.request;
  f.service.request=async(c,k,m)=>{
    const input=JSON.parse(m[1].content),past=input.date===missed;
    if(past){assert.equal(input.previousOverview.progress,undefined);assert.ok(!input.requirements.some(row=>row.title==='较新的需求'));assert.ok(input.sources.every(row=>row.id.startsWith('turn:')));if(fail)throw Error('历史日模拟失败');}
    const output=await reply(c,k,m);output.requirements=[{requirementKey:'same',title:past?'当日原需求':'较新的需求',sourceIds:[input.sources[0].id]}];return output;
  };
  await f.service.run(id,DATE);const current=JSON.stringify(f.current().dailyHistory[DATE]);
  f.write('old-chat',[...f.work('missed','遗漏工作',1,missed),...f.work('today','当天工作')]);
  f.store.saveReport(id,missed,'人工日报保留');
  fs.writeFileSync(path.join(f.p.sourceDir,'新资料.md'),'用于后续需求整理的新资料');await f.store.scanProject(id);
  const first=await f.service.run(id,DATE,'append',{catchUp:true});
  assert.match(first.backfill.results[0].error,/模拟失败/);assert.equal(first.savedVerified,true);
  // The current-day run may process new materials. Compare against that saved version before retrying history.
  const afterToday=JSON.stringify(f.current().dailyHistory[DATE]);assert.ok(afterToday.includes(JSON.parse(current)[0].id));
  fail=false;const second=await f.service.run(id,DATE,'append',{catchUp:true});assert.ok(second.backfill.results[0].savedVerified);
  const saved=f.current();assert.equal(JSON.stringify(saved.dailyHistory[DATE]),afterToday);assert.equal(saved.requirements[0].title,'较新的需求');
  assert.equal(saved.dailyHistory[missed].at(-1).requirements[0].title,'当日原需求');assert.equal(saved.reports.find(row=>row.date===missed).text,'人工日报保留');
});
test('主档案回退后从匹配的每日归档恢复检查点，保留历史文件并跳过已整理对话',async t=>{
  const f=fixture(t),id=f.p.id,prior='2026-10-11',before=fs.readFileSync(f.store.statePath);
  f.write('old-chat',f.work('saved','已整理工作',1,prior));
  await f.service.run(id,prior,'append',{recover:true});
  const archived=path.join(f.store.projectFolder(id),'每日归档',prior+'.json'),original=fs.readFileSync(archived);
  fs.writeFileSync(f.store.statePath,before);
  f.service.store=new Store(f.store.dataDir);
  assert.deepEqual(f.service.project(id).dailyDesk.days[prior].processed,JSON.parse(original).processed);
  const result=await f.service.run(id,DATE,'append',{catchUp:true});
  assert.deepEqual(result.backfill.results,[]);assert.equal(f.calls.length,1);assert.deepEqual(fs.readFileSync(archived),original);
  const unrelated={...JSON.parse(original),digest:{reportText:'不匹配的整理内容'}};fs.writeFileSync(archived,JSON.stringify(unrelated));
  fs.writeFileSync(f.store.statePath,before);
  f.service.store=new Store(f.store.dataDir);
  const mismatched=await f.service.run(id,DATE,'append',{catchUp:true});assert.match(mismatched.backfill.warning,/已有成果，整理进度缺失/);
  assert.equal(f.calls.length,1);assert.deepEqual(JSON.parse(fs.readFileSync(archived)),unrelated);
});
test('仅归档目录存在时仍能找到原会话，缓存后的归档移动也可继续读取',async t=>{
  const f=fixture(t),rows=f.work('morning','上午核对');const original=f.write('old-chat',rows);
  assert.equal((await codex.readThread({home:f.home,cwd:f.cwd,threadId:'old-chat',date:DATE})).turns.length,1);
  fs.mkdirSync(path.join(f.home,'archived_sessions'));fs.renameSync(original,path.join(f.home,'archived_sessions',path.basename(original)));fs.rmdirSync(path.join(f.home,'sessions'));
  const threads=await codex.listThreads({home:f.home,cwd:f.cwd});assert.equal(threads.length,1);assert.equal(threads[0].archived,true);
  assert.equal((await codex.readThread({home:f.home,cwd:f.cwd,threadId:'old-chat',date:DATE})).turns[0].id,'morning');
});
test('归档旧会话与新会话按上海当日接续，其他目录、子智能体和昨日不混入',async t=>{
  const f=fixture(t);f.write('old-chat',[...f.work('morning','上午未完成',1),...f.work('yesterday','昨日内容',1,'2026-10-11')],{archived:true});f.write('new-chat',f.work('afternoon','下午已完成',7));
  f.write('sibling',f.work('private','其他项目'),{directory:f.cwd+'-other'});f.write('child',f.work('agent','子智能体'),{subagent:true});
  const read=await f.reader.readProjectDay({threadId:'old-chat',cwd:f.cwd,date:DATE});assert.deepEqual(read.turns.map(t=>t.originalTurnId),['morning','afternoon']);assert.equal(read.threads.length,2);assert.ok(read.turns[1].id.includes('new-chat'));
  await f.service.run(f.p.id,DATE);assert.equal(f.calls.length,1);assert.deepEqual(f.calls[0].sources.map(s=>s.threadId),['old-chat','new-chat']);assert.equal(f.current().dailyDesk.days[DATE].threadCount,2);assert.equal(f.service.raw(f.p.id,'2026-10-11').turns.length,0);
  assert.equal((await f.service.run(f.p.id,DATE)).skipped,true);assert.equal(f.calls.length,1);
});
test('同日并行会话的最后写入时间滞后时仍按轮次日期收录', async t => {
  const f = fixture(t);
  f.service.now = () => new Date();
  const date = new Date(Date.now() + 8 * 3600000).toISOString().slice(0, 10);
  const previous = new Date(Date.parse(`${date}T00:00:00+08:00`) - 86400000);
  const previousDate = new Date(previous.getTime() + 8 * 3600000).toISOString().slice(0, 10);
  f.write('old-chat', f.work('main', '主会话工作', 1, date));
  const parallel = f.write('parallel', [
    ...f.work('yesterday', '昨日工作', 1, previousDate),
    ...f.work('resumed', '继续昨天的会话', 3, date),
  ]);
  f.write('new-chat', f.work('new', '新开的并行会话', 5, date));
  fs.utimesSync(parallel, previous, previous);

  await f.service.run(f.p.id, date);

  assert.deepEqual(f.calls[0].sources.map(source => source.turnId), ['main', 'parallel:resumed', 'new-chat:new']);
  assert.deepEqual(f.service.raw(f.p.id, date).threadIds, ['old-chat', 'parallel', 'new-chat']);
  assert.equal(f.current().dailyDesk.days[date].threadCount, 3);
  assert.equal((await f.service.run(f.p.id, date)).skipped, true);
  assert.equal(f.calls.length, 1);
});
test('fork继承的同一轮只整理一次，不同会话同编号而不同内容仍分别保存',async t=>{
  const f=fixture(t),inherited=f.work('shared-turn','父会话成果',2);f.write('old-chat',inherited,{archived:true});f.write('fork-chat',[...inherited,...f.work('new-turn','后续成果',4)]);f.write('other-chat',f.work('shared-turn','独立会话的不同工作',6));
  const read=await f.reader.readProjectDay({threadId:'old-chat',cwd:f.cwd,date:DATE});assert.equal(read.turns.length,3);assert.equal(new Set(read.turns.map(t=>t.id)).size,3);
  await f.service.run(f.p.id,DATE);assert.equal(f.service.raw(f.p.id,DATE).turns.length,3);assert.equal(f.calls[0].sources.length,3);
});
test('归档只改变来源路径，不重新处理已完成的证据',async t=>{
  const f=fixture(t),original=f.write('old-chat',f.work('done','已整理成果'));await f.service.run(f.p.id,DATE);assert.equal(f.calls.length,1);
  fs.mkdirSync(path.join(f.home,'archived_sessions'));fs.renameSync(original,path.join(f.home,'archived_sessions',path.basename(original)));
  assert.equal((await f.service.run(f.p.id,DATE)).skipped,true);assert.equal(f.calls.length,1);assert.match(f.service.raw(f.p.id,DATE).turns[0].sourceRef,/archived_sessions/);
});
test('同目录换绑定保留结果、检查点和原文，只把后续新增内容送模型',async t=>{
  const f=fixture(t);f.write('old-chat',f.work('before','此前成果'));await f.service.run(f.p.id,DATE);const before=f.current();
  f.write('new-chat',f.work('after','后续修复',7));f.store.bindCodexThread(f.p.id,{threadId:'new-chat'});
  assert.deepEqual(f.current().records,before.records);assert.deepEqual(f.current().dailyDesk,before.dailyDesk);assert.deepEqual(f.current().codex.dailySummaries,before.codex.dailySummaries);
  await f.service.run(f.p.id,DATE);assert.equal(f.calls.length,2);assert.equal(f.calls[1].sources.length,1);assert.equal(f.calls[1].sources[0].threadId,'new-chat');assert.equal(f.calls[1].previousItems.length,1);
  assert.equal(f.service.raw(f.p.id,DATE).turns.length,2);assert.equal(f.current().records.length,1);assert.equal((await f.service.run(f.p.id,DATE)).skipped,true);
});
test('绑定入口已消失时接续同目录新会话，原已收录内容和提示保留',async t=>{
  const f=fixture(t),old=f.write('old-chat',f.work('old-turn','原已收录'));await f.service.run(f.p.id,DATE);fs.unlinkSync(old);f.write('new-chat',f.work('new-turn','新会话进展',7));
  await f.service.run(f.p.id,DATE);assert.equal(f.service.raw(f.p.id,DATE).turns.length,2);assert.equal(f.calls[1].sources.length,1);assert.match(f.current().dailyDesk.days[DATE].captureWarning,/原关联会话不可读取/);
});
test('旧版本分离的同日会话档案恢复到同日，旧文件保留',async t=>{
  const f=fixture(t);f.write('old-chat',f.work('morning','归档前工作'),{archived:true});f.write('new-chat',f.work('later','新工作',7));f.store.bindCodexThread(f.p.id,{threadId:'new-chat'});
  const archive=path.join(f.store.projectFolder(f.p.id),'每日收录','会话归档','legacy',`${DATE}.json`);fs.mkdirSync(path.dirname(archive),{recursive:true});
  const old={id:'saved-only',date:DATE,timestamp:`${DATE}T00:00:00Z`,userText:'旧版已收录原文',assistantText:'保留的答复',attachments:[],sourceRef:'local:old-chat'};fs.writeFileSync(archive,JSON.stringify({date:DATE,threadId:'old-chat',turns:[old]}));
  await f.service.run(f.p.id,DATE);assert.equal(f.service.raw(f.p.id,DATE).turns.length,3);assert.ok(fs.existsSync(archive));
});
test('所有会话不可读取时不清空原文、不请求模型，失败状态可见',async t=>{
  const f=fixture(t),file=f.write('old-chat',f.work('old-turn','保留成果'));await f.service.run(f.p.id,DATE);const before=f.service.raw(f.p.id,DATE),records=f.current().records;fs.unlinkSync(file);
  await assert.rejects(f.service.run(f.p.id,DATE),/已有收录/);assert.deepEqual(f.service.raw(f.p.id,DATE),before);assert.deepEqual(f.current().records,records);assert.equal(f.calls.length,1);assert.equal(f.current().dailyDesk.days[DATE].status,'error');
  f.write('old-chat',f.work('old-turn','保留成果'));assert.equal((await f.service.run(f.p.id,DATE)).skipped,true);assert.equal(f.calls.length,1);assert.equal(f.current().dailyDesk.days[DATE].status,'ready');
});
test('部分证据已整理后归档，只发送未处理分段，保存真实待整理数',async t=>{
  const f=fixture(t),file=f.write('old-chat',[...f.work('long-a','长段甲'.repeat(2200),1),...f.work('long-b','长段乙'.repeat(2200),2)]);
  const first=await f.service.run(f.p.id,DATE);assert.ok(first.pending>0);const sent=new Set(f.calls[0].sources.map(s=>s.id));
  fs.mkdirSync(path.join(f.home,'archived_sessions'));fs.renameSync(file,path.join(f.home,'archived_sessions',path.basename(file)));
  await f.service.run(f.p.id,DATE);assert.ok(f.calls[1].sources.length>0);assert.ok(f.calls[1].sources.every(s=>!sent.has(s.id)));
});
test('读取期间改变项目目录，旧目录在途内容不写入新目录的收录',async t=>{
  const f=fixture(t);f.write('old-chat',f.work('stale','旧目录工作'));let release,started;const ready=new Promise(r=>started=r),read=f.reader.readProjectDay;
  f.reader.readProjectDay=async input=>{const result=await read(input);started();await new Promise(r=>release=r);return result;};
  const task=f.service.capture(f.p.id,{date:DATE,materialHistory:false});await ready;const next=path.join(f.root,'different');fs.mkdirSync(next);f.store.updateProject(f.p.id,{devDir:next});release();await task;
  assert.equal(f.service.raw(f.p.id,DATE).turns.length,0);assert.equal(f.calls.length,0);
});
test('归档目录链接越界拒绝读取，日期无效在扫描前拒绝',async t=>{
  const f=fixture(t),outside=path.join(f.root,'outside');fs.mkdirSync(outside);fs.symlinkSync(outside,path.join(f.home,'archived_sessions'),'junction');
  fs.writeFileSync(path.join(outside,'rollout-private.jsonl'),JSON.stringify({type:'session_meta',payload:{id:'private',cwd:f.cwd}})+'\n');
  assert.deepEqual(await codex.listThreads({home:f.home,cwd:f.cwd}),[]);await assert.rejects(f.reader.readProjectDay({threadId:'old-chat',cwd:f.cwd,date:'2026-02-30'}),/日期/);
});
test('此前日期的归档不扫描正文，旧超长消息不误报当日遗漏',async t=>{
  const f=fixture(t);f.write('old-chat',f.work('today','当天工作'));
  const old=f.write('earlier',f.work('last-month','上月工作',1,'2026-09-01'),{archived:true});
  fs.appendFileSync(old,JSON.stringify({type:'event_msg',timestamp:'2026-09-01T01:00:00Z',payload:{type:'user_message',message:'旧超长内容'.repeat(400000)}})+'\n');
  fs.utimesSync(old,new Date('2026-09-02'),new Date('2026-09-02'));
  const read=await f.reader.readProjectDay({threadId:'old-chat',cwd:f.cwd,date:DATE});assert.equal(read.threads.length,1);assert.equal(read.workTruncated,false);assert.equal(read.warning,'');
});
