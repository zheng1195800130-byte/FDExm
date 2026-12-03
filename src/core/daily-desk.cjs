'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { requestJson, requiresApiKey } = require('./model-api.cjs');
const { groupCompletedTurns } = require('./summarizer.cjs');
const {targets,collectReferences,validateModelTags} = require('./material-tags.cjs');
const {presetPrompt} = require('./summary-preset.cjs');
const {materialOnly,organizedReport}=require('./daily-report.cjs');
const {conversationText,parts,confirmationPoints,fileEvidence}=require('./daily-evidence.cjs');
const {documentConfirmations}=require('./document-confirmations.cjs');
const {isOfficeTemporaryFile,isMeetingArchiveFile}=require('./files.cjs');
const {latestDate,requirementsAt}=require('./daily-history.cjs');
const focus=require('./business-focus.cjs');
const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const clean = (value, max = 2000) => String(value || '').replace(/\u0000/g, '').replace(/data:[^\s]+;base64,[a-z0-9+/=\r\n]+/gi, '[媒体内容省略]').replace(/[a-z0-9+/]{512,}={0,2}/gi, '[长编码省略]').trim().slice(0, max);
const localDate = time => new Date(new Date(time).getTime() + 8 * 3600000).toISOString().slice(0, 10);
const yesterday = date => new Date(Date.parse(`${date}T00:00:00Z`) - 86400000).toISOString().slice(0, 10);
const RECENT_DAYS = 7;
const validDate = date => typeof date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(date) && Number.isFinite(Date.parse(`${date}T00:00:00Z`)) && new Date(`${date}T00:00:00Z`).toISOString().slice(0,10) === date;
const sourceFiles = p => (p.files || []).filter(f => !f.hidden && !f.missing && !isOfficeTemporaryFile(f.path||f.name||'') &&
  ['原始资料', '补充资料'].includes(f.kind) && !(f.kind==='补充资料' && isMeetingArchiveFile(f.path)));
const sameCwd = (a,b) => !!a && !!b && require('./material-tags.cjs').canonical(a) === require('./material-tags.cjs').canonical(b);
const turnContent = turn => JSON.stringify([turn.date,turn.timestamp,turn.userText,turn.assistantText,turn.attachments || [],!!turn.shortened]);
// Previous summaries are context, never a requirement to fabricate fresh evidence.
const priorContext = i => ({issueKey:i.issueKey,title:i.title,cause:clean(i.cause,100),action:clean(i.action,100),result:clean(i.result,140),status:i.status,relatedIssueKeys:i.relatedIssueKeys || [],sourceIds:[...new Set([...(i.sourceIds || []),...(i.turnIds || []).map(id=>`turn:${id}`)])]});
// Coalesce only explicit identities/known aliases after evidence validation.
// Equal titles, shared sources or belonging to the same project are not identity.
function mergeLinked(rows,key,related,existing=[]){
  const ids=row=>[row[key],...(row[related]||[])],groups=[];
  for(const row of rows){
    const keys=new Set(ids(row));let changed=true;
    while(changed){changed=false;for(const old of existing)if(ids(old).some(id=>keys.has(id)))for(const id of ids(old))if(!keys.has(id)){keys.add(id);changed=true;}}
    const matches=groups.filter(group=>[...group.keys].some(id=>keys.has(id)));
    const members=[...matches.flatMap(group=>group.rows),row];for(const group of matches)for(const id of group.keys)keys.add(id);
    for(const group of matches)groups.splice(groups.indexOf(group),1);groups.push({rows:members,keys});
  }
  const unique=values=>[...new Set(values.filter(Boolean))];
  return groups.map(group=>{
    const ordered=group.rows.map((row,index)=>({row,index})).sort((a,b)=>String(a.row.sourceLastAt||'').localeCompare(String(b.row.sourceLastAt||''))||a.index-b.index).map(i=>i.row),latest=ordered.at(-1);
    const stable=existing.find(row=>ids(row).some(id=>group.keys.has(id)))?.[key]||ordered[0][key];
    const times=unique(ordered.flatMap(row=>[row.sourceFirstAt,row.sourceLastAt])).sort();
    const merged={...latest,[key]:stable,[related]:[...group.keys].filter(id=>id!==stable),sourceIds:unique(ordered.flatMap(row=>row.sourceIds||[])),sourceRef:unique(ordered.flatMap(row=>(row.sourceRef||'').split('\n'))).join('\n').slice(0,4000),attachments:[...new Map(ordered.flatMap(row=>row.attachments||[]).map(a=>[JSON.stringify(a),a])).values()].slice(0,30),sourceFirstAt:times[0]||'',sourceLastAt:times.at(-1)||''};
    if(key==='requirementKey')merged.description=unique(ordered.map(row=>row.description)).join('；').slice(0,2000);
    if(key==='issueKey'){merged.action=unique(ordered.map(row=>row.action)).join('；').slice(0,800);merged.turnIds=unique(ordered.flatMap(row=>row.turnIds||[]));}
    if(key==='confirmationKey'){
      merged.requirementKeys=unique(ordered.flatMap(row=>row.requirementKeys||[]));
      // Contradictory conclusions with no later evidence must remain open.
      if(latest.status==='已解决'&&ordered.some(row=>row.status==='待确认'&&(!latest.sourceLastAt||!row.sourceLastAt||row.sourceLastAt===latest.sourceLastAt))){merged.status='待确认';merged.resolution='';}
    }
    return merged;
  });
}
function carryover(project, date) {
  const previous = yesterday(date), result = [];
  const closed = new Set(focus.records((project.records || []).filter(item => item.date > previous && item.issueKey && item.status === '已完成')).map(item => item.issueKey));
  for (const item of focus.records((project.records || []).filter(row => row.date === previous && ['进行中','未解决','待验证'].includes(row.status)))) {
    if (!closed.has(item.issueKey)) result.push({ key: item.issueKey || item.id, type: '昨日工作', text: clean(`${item.title}：${item.result || item.action || '尚未完成'}`, 240), date: previous });
  }
  for (const item of focus.confirmations(project.requirementConfirmations)) if (item.status !== '已解决') result.push({ key: item.confirmationKey || item.id, type: '待客户确认', text: clean(`${item.scenario}：${item.question}`,240), date: item.sourceLastAt ? localDate(item.sourceLastAt) : '' });
  for (const item of focus.requirements(project.requirements)) if (item.status!=='已完成') for (const question of item.questions || []) if (!result.some(r=>r.text.includes(question))) result.push({key:item.requirementKey || item.id,type:'需求待确认',text:clean(`${item.title}：${question}`,240),date:item.sourceLastAt?localDate(item.sourceLastAt):''});
  const blocker=focus.cleanText(project.blocker) || focus.overview(project.dailyDesk?.overview)?.blocker;
  if (blocker) result.unshift({ key: 'project-blocker', type: '项目卡点', text: clean(blocker,240), date: '' });
  return result.slice(0,30);
}
class DailyDesk {
  constructor({ store, reader, getModel, getRules = () => '', commit = fn => Promise.resolve().then(fn), notify = () => {}, now = () => new Date(), request = requestJson, prepare = async () => {} }) {
    Object.assign(this,{store,reader,getModel,getRules,commit,notify,now,request,prepare});
    this.captures = new Map(); this.runs = new Map(); this.stopped = false;
  }
  project(id) { const project = this.store.getProject(id); return project && !project.archivedAt ? project : undefined; }
  isCurrent(id, revision) { const p = this.project(id); return !!p && (p.archiveRevision || 0) === revision; }
  file(id,date) { if (!validDate(date)) throw new Error('日期无效'); return path.join(this.store.projectFolder(id),'每日收录',`${date}.json`); }
  raw(id,date) { try { return JSON.parse(fs.readFileSync(this.file(id,date),'utf8')); } catch (e) { if (e.code === 'ENOENT') return { date, turns: [] }; throw new Error('本地每日收录损坏，请保留档案后恢复'); } }
  capture(id,scope={}) {
    if (this.stopped) return Promise.resolve();
    if (scope.date !== undefined && !validDate(scope.date)) return Promise.reject(new Error('日期无效'));
    const current=this.captures.get(id);
    if (current) {
      if(scope.date || scope.dates || current.scoped)return current.promise.catch(()=>{}).then(()=>this.capture(id,scope));
      current.dirty=true;return current.promise;
    }
    const job = {dirty:false,scoped:!!(scope.date||scope.dates)};
    job.promise = (async () => { let result;do { job.dirty=false;result=await this.captureOnce(id,scope); } while(job.dirty && !this.stopped);return result; })().finally(()=>this.captures.delete(id));
    this.captures.set(id,job); return job.promise;
  }
  async captureOnce(id,scope={}) {
    const project = this.project(id); if (!project || this.stopped) return;
    const archiveRevision = project.archiveRevision || 0;
    const date=scope.date||localDate(this.now()),dates=scope.dates||(scope.date?[date]:[yesterday(date),date]),threadId=project.codex?.threadId || '';
    const range=scope.dates&&threadId&&this.reader.readProjectRange
      ? await this.reader.readProjectRange({threadId,cwd:project.devDir,from:dates[0],to:dates.at(-1)}) : null;
    const captured=[];
    for (const day of dates) {
      const input={threadId,cwd:project.devDir,history:true,date:day};
      const read = range ? {...range,turns:range.turns.filter(turn=>turn.date===day)}
        : threadId ? await (this.reader.readProjectDay ? this.reader.readProjectDay(input) : this.reader.readThread(input)) : {turns:[]};
      if (this.stopped || !this.isCurrent(id, archiveRevision) || this.project(id)?.codex?.threadId !== threadId || !sameCwd(this.project(id)?.devDir,project.devDir)) return;
      const scopedIds=new Set([threadId,...(read.threads || []).map(thread=>thread.id)]);
      const prior=this.raw(id,day), same=prior.cwd?sameCwd(prior.cwd,project.devDir):scopedIds.has(prior.threadId);
      const metadata=this.project(id).dailyDesk?.days?.[day],processed={...(metadata?.processed || {})},sourceCheckpoints={...(metadata?.sourceCheckpoints || {})};
      const byId=new Map((same?prior.turns:[]).map(t=>[t.id,t]));
      // Older versions moved the day's earlier chat to a separate local file
      // when rebinding. Recover only archives verified against this exact cwd.
      const archiveRoot=path.join(this.store.projectFolder(id),'每日收录','会话归档');
      if(read.threads && fs.existsSync(archiveRoot))for(const entry of fs.readdirSync(archiveRoot,{withFileTypes:true})){
        if(!entry.isDirectory() || entry.isSymbolicLink())continue;
        const file=path.join(archiveRoot,entry.name,`${day}.json`);
        if(!fs.existsSync(file))continue;
        const stat=fs.lstatSync(file);if(!stat.isFile() || stat.isSymbolicLink() || stat.size>32*1024*1024)continue;
        let archived;try{archived=JSON.parse(fs.readFileSync(file,'utf8'));}catch{continue;}
        if(!scopedIds.has(archived.threadId) || !Array.isArray(archived.turns))continue;
        for(const turn of archived.turns)if(turn.date===day&&!byId.has(turn.id))byId.set(turn.id,{...turn,threadId:turn.threadId||archived.threadId});
      }
      for (const turn of groupCompletedTurns(read.turns).get(day) || []) {
        const user=clean(turn.userText,12000),assistant=clean(turn.assistantText,16000);
        let next={id:turn.id,date:day,timestamp:turn.timestamp || '',userText:user,assistantText:assistant,sourceRef:clean(turn.sourceRef,4000),attachments:(turn.attachments || []).slice(0,20), shortened: user.length < String(turn.userText || '').length || assistant.length < String(turn.assistantText || '').length};
        if(read.threads)next={...next,threadId:turn.threadId,originalTurnId:turn.originalTurnId || turn.id};
        const previous=[...byId.values()].find(old=>(old.originalTurnId || old.id)===(turn.originalTurnId || turn.id) && ((old.threadId || prior.threadId)===turn.threadId || (old.timestamp===next.timestamp && turnContent(old)===turnContent(next))));
        if(previous){
          next.id=previous.id;
          // Moving a rollout into the archive changes its path, not evidence.
          // Preserve full and partial checkpoints instead of charging again.
          if(turnContent(previous)===turnContent(next)){
            if(processed[previous.id]===hash(previous))processed[next.id]=hash(next);
            const text=`用户：${conversationText(previous.userText)}\nCodex：${previous.assistantText}`;
            for(const [index,textPart] of parts(text).entries()){
              const sourceId=index?`turn:${previous.id}:part:${index+1}`:`turn:${previous.id}`;
              if(sourceCheckpoints[sourceId]===hash([hash(previous),textPart]))sourceCheckpoints[sourceId]=hash([hash(next),textPart]);
            }
          }
        }
        byId.set(next.id,next);
      }
      const turns=[...byId.values()].sort((a,b)=>a.timestamp.localeCompare(b.timestamp));
      const threadIds=[...new Set(turns.map(turn=>turn.threadId || prior.threadId || threadId).filter(Boolean))];
      const raw={date:day,threadId,cwd:project.devDir,threadIds,threads:read.threads || [],warning:read.warning || '',turns,partial:!!(read.workTruncated ?? read.truncated) || turns.some(t=>t.shortened)};
      const fingerprint=hash(raw),unfinishedCount=(read.turns||[]).filter(turn=>turn.date===day&&!turn.completed).length;
      if(scope.dates&&!turns.length&&!unfinishedCount&&!metadata?.count&&!metadata?.unfinishedCount)continue;
      captured.push(day);
      const unprocessedCount=turns.filter(t=>processed[t.id] !== hash(t)).length+(metadata?.pendingFiles || 0);
      if (metadata?.fingerprint !== fingerprint || metadata?.unfinishedCount!==unfinishedCount || metadata?.unprocessedCount!==unprocessedCount || (day<date && !metadata?.archivedAt)) await this.commit(()=>{
        if (this.stopped || !this.isCurrent(id, archiveRevision) || this.project(id)?.codex?.threadId !== threadId || !sameCwd(this.project(id)?.devDir,project.devDir)) return;
        if (prior.threadId && !same && prior.turns.length) this.store._atomicWrite(path.join(this.store.projectFolder(id),'每日收录','会话归档',hash(prior.threadId).slice(0,16),`${day}.json`),JSON.stringify(prior,null,2));
        this.store._atomicWrite(this.file(id,day),JSON.stringify(raw,null,2));
        this.store.saveDailyDesk(id,day,{fingerprint,threadId,threadIds,threadCount:threadIds.length,unfinishedCount,captureWarning:raw.warning,...(metadata?.processed || Object.keys(processed).length?{processed}:{}),...(metadata?.sourceCheckpoints || Object.keys(sourceCheckpoints).length?{sourceCheckpoints}:{}),count:turns.length,unprocessedCount,partial:raw.partial,...(metadata?.status==='running'&&!this.runs.has(id)?{status:'idle',message:'上次整理中断，可点击重试'}:{}),...(day<date?{archivedAt:this.now().toISOString()}:{}),capturedAt:this.now().toISOString()});
        this.notify({dailyCaptured:id,codexUpdated:id});
      });
    }
    if(!this.isCurrent(id,archiveRevision))return;
    const current={...this.project(id),managementDir:this.store.projectFolder(id)};
    const historyToken=hash(['material-tags-v1',threadId,targets(current).map(item=>item.id).sort()]);
    let materialTurns=[],historyReadFailed=false;
    if(scope.materialHistory!==false&&threadId&&current.materialTagHistoryToken!==historyToken){
      // One bounded, local-only history read on first link or catalog changes. Never requests a model.
      let history;try{history=await this.reader.readThread({threadId,cwd:current.devDir,history:true});}catch{history={turns:[]};historyReadFailed=true;}
      if(this.stopped||!this.isCurrent(id,archiveRevision)||this.project(id)?.codex?.threadId!==threadId)return;
      materialTurns=[...groupCompletedTurns(history.turns).values()].flat();
    }
    const allHints=[...(current.materialReferences||[]),...collectReferences(current,materialTurns),...captured.flatMap(day=>collectReferences(current,this.raw(id,day).threadId===threadId?this.raw(id,day).turns:[]))];
    const uniqueHints=[...new Map(allHints.map(h=>[`${h.targetId}:${h.turnId}:${h.evidence}`,h])).values()].sort((a,b)=>String(a.sourceAt).localeCompare(String(b.sourceAt))).slice(-200);
    await this.commit(()=>{if(!this.stopped&&this.isCurrent(id,archiveRevision)&&this.project(id)?.codex?.threadId===threadId){const before=JSON.stringify([current.materialReferences,current.materialAnnotations,current.materialTagHistoryToken]);const saved=this.store.saveMaterialReferences(id,uniqueHints,historyReadFailed||scope.materialHistory===false?current.materialTagHistoryToken:historyToken);if(before!==JSON.stringify([saved.materialReferences,saved.materialAnnotations,saved.materialTagHistoryToken]))this.notify({materialsUpdated:id});this.rollover(id,date);}});
    return {dates:captured,partial:!!range?.workTruncated};
  }
  rollover(id,date=localDate(this.now())) {
    const p=this.store.getProject(id, project => {
      const days = Object.entries(project.dailyDesk?.days || {}).filter(([day,value]) => day<date && (!value.closedAt || (value.organizedAt && value.archivedDigestAt!==value.organizedAt)));
      const pending = new Set(days.map(([day]) => day));
      return { archivedAt: project.archivedAt, days, reports: project.reports.filter(report => pending.has(report.date)),
        records: project.records.filter(record => pending.has(record.date)).map(record => record.date) };
    });
    if (!p || p.archivedAt) return;
    for (const [day,value] of p.days) {
      const file=path.join(this.store.projectFolder(id),'每日归档',`${day}.json`);
      // A restored digest alone is not a complete replacement for its archive.
      if(value.digest&&!value.organizedAt&&fs.existsSync(file))continue;
      // Archive locally only. A human-saved report always wins.
      const report=(p.reports||[]).find(r=>r.date===day);
      if (!report || report.autoArchived) {
        if(value.digest?.workEvidenceVersion===2&&value.digest.reportText?.trim())this.store.saveOrganizedReport(id,day);
        else {
          const text=(value.digest || p.records.includes(day)) && this.store.generateReport(id,day).text;
          if(text && (text!==report?.text || !fs.existsSync(path.join(this.store.projectFolder(id),'日报',`${day}.md`))))this.store.saveReport(id,day,text,{automatic:true});
        }
      }
      const archive={...value,closedAt:this.now().toISOString()};
      this.store._atomicWrite(file,JSON.stringify(archive,null,2));
      this.store.saveDailyDesk(id,day,{closedAt:archive.closedAt,archivedAt:value.archivedAt || archive.closedAt,archivedDigestAt:value.organizedAt || ''});
    }
  }
  async allCapture() { for (const p of this.store.listProjects().filter(p=>!p.archivedAt)) await this.capture(p.id).catch(error=>this.notify({warning:`${p.name}：${error.message}`})); }
  run(id,date=localDate(this.now()),mode='append',{catchUp=false,recover=false}={}) {
    if (!validDate(date)) return Promise.reject(new Error('日期无效'));
    if(!['append','replace'].includes(mode))return Promise.reject(new Error('整理方式无效'));
    if (this.runs.has(id)) return this.runs.get(id);
    const revision=this.project(id)?.archiveRevision||0;
    const promise=(async()=>{
      const today=localDate(this.now()),historical=recover&&date<today;
      await this.prepare(id,{historical});
      if(this.stopped||!this.isCurrent(id,revision))throw new Error('项目不存在、已归档或状态已改变');
      const backfill=catchUp&&mode==='append'&&date===today?await this.backfill(id,date,revision):null;
      if(this.stopped||!this.isCurrent(id,revision))throw new Error('项目不存在、已归档或状态已改变');
      try{return {...await this.organize(id,date,historical?'append':mode,{historical}),backfill};}
      catch(error){if(!backfill?.results.some(result=>result.savedVerified))throw error;return {backfill,error:error.message};}
    })().catch(async error=>{
      if(!this.stopped&&this.isCurrent(id,revision))await this.commit(()=>{this.store.saveDailyDesk(id,date,{status:'error',message:clean(error.message,240)});this.notify({dailyUpdated:id});});
      throw error;
    }).finally(()=>this.runs.delete(id)); this.runs.set(id,promise); return promise;
  }
  async backfill(id,date,revision) {
    const dates=[];let day=date;
    for(let offset=1;offset<RECENT_DAYS;offset++){day=yesterday(day);dates.unshift(day);}
    const results=[],missingProgress=[];
    const scope=await this.capture(id,{dates,materialHistory:false}).catch(error=>({dates:[],warning:clean(error.message,240)}));
    for(const day of scope?.dates||[]){
      if(this.stopped||!this.isCurrent(id,revision))break;
      const metadata=this.project(id).dailyDesk?.days?.[day];
      if((metadata?.unprocessedCount||0)<=(metadata?.pendingFiles||0))continue;
      if(metadata.digest&&!metadata.organizedAt){missingProgress.push(day);continue;}
      try{results.push({date:day,...await this.organize(id,day,'append',{historical:true,captured:true})});}
      catch(error){results.push({date:day,error:error.message});}
    }
    const waiting=(scope?.dates||[]).filter(day=>this.project(id)?.dailyDesk?.days?.[day]?.unfinishedCount);
    const warning=[scope?.warning,scope?.partial?'部分历史对话未能完整读取，可选日期单独补整理':'',missingProgress.length?`${missingProgress.join('、')} 已有成果，整理进度缺失，可单独补整理`:''].filter(Boolean).join('；');
    return {results,waiting,warning};
  }
  async organize(id,date,mode='append',{historical=false,captured=false}={}) {
    if(!captured)await this.capture(id,{date,materialHistory:false});
    let p=this.project(id); if (!p) throw new Error('项目不存在或已归档，请先恢复项目');
    const archiveRevision=p.archiveRevision||0;
    const {config,apiKey}=this.getModel();
    if (!config.enabled || (requiresApiKey(config) && !apiKey)) throw new Error('请先配置并启用整理模型');
    const replacing=mode==='replace';
    const threadId=p.codex?.threadId || '',raw=this.raw(id,date),day=p.dailyDesk?.days?.[date] || {},processed=!replacing&&day.evidenceVersion===3?day.processed || {}:{},fileCheckpoints=p.dailyDesk?.fileCheckpoints || {};
    const sources=[],pending=[],nextProcessed={...processed},nextFiles={...fileCheckpoints},nextParts={...(!replacing&&day.evidenceVersion===3?day.sourceCheckpoints || {}:{})},questionBatch=new Set(); let budget=18000,shortened=false;
    const append=(source,fingerprint)=>{
      const checkpoint=hash([fingerprint,source.text]);
      if(nextParts[source.id]===checkpoint)return true;
      if(source.id.startsWith('file:')&&Object.values(p.dailyDesk?.days||{}).some(previous=>previous.sourceCheckpoints?.[source.id]===checkpoint)){nextParts[source.id]=checkpoint;return true;}
      if(source.confirmationPoint&&fileCheckpoints[source.fileId]&&(p.requirementConfirmations||[]).some(item=>(item.sourceIds||[]).includes(source.id))&&Object.values(p.dailyDesk?.days||{}).some(previous=>previous.sourceCheckpoints?.[source.id]===hash([fileCheckpoints[source.fileId],source.text]))){nextParts[source.id]=checkpoint;return true;}
      if(source.confirmationPoint&&!source.structuredConfirmation&&!questionBatch.has(source.confirmationPoint)&&questionBatch.size>=8)return false;
      if(source.text.length>budget)return false;
      if(source.confirmationPoint&&!source.structuredConfirmation)questionBatch.add(source.confirmationPoint);
      budget-=source.text.length;sources.push(source);nextParts[source.id]=checkpoint;return true;
    };
    // Explicit customer question sheets take priority over large background
    // directories. Their numbered questions remain independently traceable.
    const files=historical?[]:sourceFiles(p).sort((a,b)=>Number(confirmationPoints(b).length>0)-Number(confirmationPoints(a).length>0));
    const appendFile=file=>{
      const points=confirmationPoints(file),fingerprint=hash([file.path,file.mtime,file.textPreview,file.description,...(points.length?['questions-v3']:[])]);
      if(fileCheckpoints[file.id]===fingerprint)return;
      const chunks=fileEvidence(file,raw.turns),complete=chunks.map(source=>append(source,fingerprint)).every(Boolean);
      if(complete)nextFiles[file.id]=fingerprint;else{delete nextFiles[file.id];pending.push(`file:${file.id}`);}
    };
    // A large morning discussion must not starve the latest completion or
    // customer decision. Deferred evidence still has its own next-batch cursor.
    for (const turn of (sameCwd(raw.cwd,p.devDir) || raw.threadId===threadId)?[...raw.turns].reverse():[]) {
      const fingerprint=hash(turn); if (processed[turn.id]===fingerprint) continue;
      const text=`用户：${conversationText(turn.userText)}\nCodex：${turn.assistantText}`;
      const complete=parts(text).map((text,index)=>append({id:index?`turn:${turn.id}:part:${index+1}`:`turn:${turn.id}`,turnId:turn.id,threadId:turn.threadId || raw.threadId,timestamp:turn.timestamp,text,sourceRef:turn.sourceRef,attachments:turn.attachments},fingerprint)).every(Boolean);
      if(complete)nextProcessed[turn.id]=fingerprint;else pending.push(turn.id);
    }
    // Today's work must reach the joint request even with a backlog of question
    // sheets. Question sheets still precede ordinary background materials.
    for(const file of files.filter(file=>confirmationPoints(file).length))appendFile(file);
    for(const file of files.filter(file=>!confirmationPoints(file).length))appendFile(file);
    shortened=pending.length>0;
    if (!sources.length) {
      if(day.status==='error'||JSON.stringify(nextFiles)!==JSON.stringify(fileCheckpoints)||JSON.stringify(nextParts)!==JSON.stringify(day.sourceCheckpoints||{}))await this.commit(()=>{
        const counts=historical?{}:{pendingFiles:pending.filter(id=>id.startsWith('file:')).length,pending:pending.length,unprocessedCount:pending.length,pendingConfirmations:0};
        if(this.isCurrent(id,archiveRevision)&&this.project(id)?.codex?.threadId===threadId){this.store.saveDailyDesk(id,date,{fileCheckpoints:nextFiles,sourceCheckpoints:nextParts,...counts,status:day.organizedAt?'ready':'idle',message:'读取已恢复，没有新增内容，未调用模型'});this.notify({dailyUpdated:id});}
      });
      await this.commit(()=>{if(this.isCurrent(id,archiveRevision)&&this.project(id)?.codex?.threadId===threadId){this.store.saveOrganizedReport(id,date);this.store.saveDailyVersion(id,date);}});
      return {skipped:true,pending:pending.length,...this.outcome(id,date),message:day.unfinishedCount?'当天对话还在进行，请在回复结束后再次整理':'没有新增内容，已保存成果保留'};
    }
    sources.sort((a,b)=>String(a.timestamp || '').localeCompare(String(b.timestamp || '')) || a.id.localeCompare(b.id,undefined,{numeric:true}));
    const older=date<latestDate(p),context=older?requirementsAt(p,date):p;
    const business=focus.project({...p,...context});
    const previous=older?Object.entries(business.dailyDesk?.days||{}).filter(([day,value])=>day<=date&&value.digest?.overview).sort(([a],[b])=>b.localeCompare(a))[0]?.[1].digest.overview||{}:business.dailyDesk?.overview||{};
    const coveredTurns=new Set(sources.filter(source=>source.turnId).map(source=>source.turnId));
    const previousItems=((business.codex?.dailySummaries || []).find(s=>s.date===date)?.items || []).filter(item=>!materialOnly(item)&&(!replacing||!(item.turnIds||[]).length||(item.turnIds||[]).some(id=>!coveredTurns.has(id))));
    const materialReferences=[];let tagBudget=2400;
    for(const hint of [...p.materialReferences||[]].reverse()){
      if(hint.labels.length||!sources.some(source=>source.id===`turn:${hint.turnId}`))continue;
      const compact={targetId:hint.targetId,turnId:hint.turnId,evidence:clean(hint.evidence,500),labels:hint.labels,sourceAt:hint.sourceAt,sourceRef:clean(hint.sourceRef,400)};
      const size=JSON.stringify(compact).length;if(size>tagBudget)continue;tagBudget-=size;materialReferences.push(compact);if(materialReferences.length>=10)break;
    }
    const input={date,project:p.name,projectContext:{customer:p.customer||'',stage:older?'':p.stage||'',nextAction:older?'':focus.cleanText(p.nextAction),blocker:older?'':focus.cleanText(p.blocker)},sources,previousOverview:previous,previousItems:previousItems.slice(-20).map(priorContext),
      materialReferences,
      requirements:(business.requirements || []).slice(-60).map(i=>({requirementKey:i.requirementKey,title:i.title,description:clean(i.description,120),relatedRequirementKeys:i.relatedRequirementKeys||[]})),
      confirmations:(business.requirementConfirmations || []).slice(-40).map(i=>({confirmationKey:i.confirmationKey,scenario:clean(i.scenario,120),question:clean(i.question,100),workaround:clean(i.workaround,100),status:i.status,relatedConfirmationKeys:i.relatedConfirmationKeys||[]})),carryover:carryover(older?{...business,blocker:'',records:business.records.filter(row=>row.date<=date),dailyDesk:{overview:previous}}:business,date)};
    const schema='输出 JSON：{overview:{scene:"整体业务场景",requirements:"整体交付目标",progress:"整体能力与当前阶段",nextAction:"主要交付动作",blocker:"关键依赖；五项各一两句，非当天任务清单"},items:[{issueKey,title,cause,action,result,status:"已完成|进行中|未解决|待验证",sourceIds:["本次来源编号"],relatedIssueKeys:[]}],requirements:[{requirementKey,title,description,status:"已明确|待确认",sourceIds:[],relatedRequirementKeys:[]}],confirmations:[{confirmationKey,scenario,question,workaround,status:"待确认|已解决",resolution,sourceIds:[],relatedConfirmationKeys:[],requirementKeys:[]}],materialTags:[{targetId,turnId,evidence:"与 materialReferences 完全相同的用户介绍",labels:["标签"]}],reportText:"先交代有证据的当天需求或测试背景，再写问题、处理与结果的简短日报",reportIssueKeys:["日报涵盖的全部当日工作编号"]}。sources中的structuredConfirmation由程序按原文字段直接保存，不要在confirmations重复返回；已填写的客户回复可更新需求和概览，不能冒充当天完成的工作。materialTags可为空，仅引用materialReferences的目标与用户原话，标签须原话出现或引用已验证分类，不能根据Codex答复、正文、文件名推断；不要把工作任务名当成资料用途。items、requirements和confirmations只返回本次新增或更新事项；未涉及的旧事项由程序原样保留，不要重复输出。同一编号只输出一次，relatedIssueKeys、relatedRequirementKeys、relatedConfirmationKeys不能包含本项自身编号；同一业务多轮修改合成一项，已有编号或别名沿用，不按每轮问答拆条。延续旧工作时沿用issueKey或relatedIssueKeys，概括关联处理和最新结果，旧真实来源与附件由程序合回。每个新增或更新事项至少逐字引用sources中一个本次来源id，不使用文件名、路径、数字序号或自造编号代替。previousItems的来源只代表已整理上下文，不能单独证明新的变化。contextOnly=true的文件仅用于理解业务与需求，不能当作当天已分析、已开发或已交付的工作；items必须有当天对话证据。reportText只概括当天对话和previousItems的真实工作，不复述资料里的历史业务，不把修改时间当工作日期；reportIssueKeys列出日报涵盖的全部工作编号，包括previousItems；只新增资料时保持已有日报，当天没有工作留空。';
    await this.commit(()=>{if(!this.isCurrent(id,archiveRevision))throw new Error('项目已归档或状态已改变，已停止整理');this.store.saveDailyDesk(id,date,{status:'running',message:'正在整理当前日期的新增内容'});this.notify({dailyUpdated:id});});
    try {
      if(!this.isCurrent(id,archiveRevision))throw new Error('项目已归档或状态已改变，已停止整理');
      const output=await this.request(config,apiKey,[{role:'system',content:clean(this.getRules(),12000)+'\n以下为本次 FDE 简洁输出的优先约束：\n'+fs.readFileSync(path.join(__dirname,'daily-desk-rules.md'),'utf8')+presetPrompt(this.store.getSettings().summaryPreset)+'\n'+schema+'\n'+focus.RULES},{role:'user',content:JSON.stringify(input)}],undefined,{maxTokens:sources.some(s=>s.confirmationPoint)?9000:4500,sourceAliases:true});
      if(this.stopped || !this.isCurrent(id,archiveRevision) || this.project(id)?.codex?.threadId!==threadId || this.project(id)?.sourceDir!==p.sourceDir || this.project(id)?.devDir!==p.devDir) throw new Error('项目关联或归档状态已改变，已忽略旧整理结果');
      const result=validate(output,sources,previousItems,{requirements:context.requirements,confirmations:context.requirementConfirmations,knownConfirmationSources:files.flatMap(file=>fileEvidence(file,raw.turns)),allowPartialConfirmations:true});
      for(const point of result.pendingConfirmationPoints){
        for(const source of sources.filter(source=>source.confirmationPoint===point))delete nextParts[source.id];
        for(const file of files)if(point.startsWith(file.id+':')){delete nextFiles[file.id];if(!pending.includes(`file:${file.id}`))pending.push(`file:${file.id}`);}
      }
      const materialTags=validateModelTags(output.materialTags,input.materialReferences);
      await this.commit(()=>{
        if(this.stopped || !this.isCurrent(id,archiveRevision) || this.project(id)?.codex?.threadId!==threadId) throw new Error('会话或归档状态已变化');
        const pendingFiles=historical?day.pendingFiles||0:pending.filter(id=>id.startsWith('file:')).length;
        this.store.applyDailyDesk(id,{date,mode,threadId,items:result.items,requirements:result.requirements,confirmations:result.confirmations,materialTags,digest:{overview:result.overview,reportText:organizedReport(p.name,result,output,{hasTurns:sources.some(s=>s.id.startsWith('turn:')),previousDigest:replacing?null:day.digest}),workEvidenceVersion:2},processed:nextProcessed,fileCheckpoints:nextFiles,sourceCheckpoints:nextParts,evidenceVersion:3,pendingFiles,pending:pending.length+(historical?pendingFiles:0),partial:!!(raw.partial||shortened||result.pendingConfirmationPoints.length),pendingConfirmations:historical?day.pendingConfirmations||0:result.pendingConfirmationPoints.length,fingerprint:hash(sources)});
        this.rollover(id);
        this.notify({dailyUpdated:id});
      });
      return {updated:true,pending:pending.length,pendingConfirmations:result.pendingConfirmationPoints.length,partial:!!(raw.partial||shortened||result.pendingConfirmationPoints.length),...this.outcome(id,date)};
    } catch(error) {
      const message=clean(error.message,240).replaceAll(apiKey || '\u0000','[密钥省略]');
      await this.commit(()=>{if(this.isCurrent(id,archiveRevision)){this.store.saveDailyDesk(id,date,{status:'error',message});this.notify({dailyUpdated:id});}});throw new Error(message);
    }
  }
  outcome(id,date){
    const p=focus.project(this.project(id)),day=p.dailyDesk?.days?.[date]||{};
    return {...this.store.verifyDailySaved(id,date),workCount:(p.records||[]).filter(item=>item.date===date&&(item.manual||item.confirmed||!materialOnly(item))).length,reportSaved:(p.reports||[]).some(report=>report.date===date),unfinishedCount:day.unfinishedCount||0,archiveWarning:p.archiveWarning||''};
  }
  async runAll(date=localDate(this.now())) {
    const results=[];
    for(const p of this.store.listProjects().filter(p=>!p.archivedAt)) {if(!this.project(p.id))continue;try{results.push({id:p.id,name:p.name,...await this.run(p.id,date)});}catch(error){results.push({id:p.id,name:p.name,error:error.message});}}
    return {date,results};
  }
  stop(){this.stopped=true;}
}
function validate(output,sources,previousItems=[],existing={}) {
  if(!output || typeof output!=='object' || !output.overview || typeof output.overview!=='object' || typeof output.reportText!=='string' || output.reportText.length>5000) throw new Error('整理结果格式无效，原记录保留');
  const allowed=new Map(sources.map(s=>[s.id,s]));
  const list=(key,max=40)=>{if(!Array.isArray(output[key]) || output[key].length>max)throw new Error('整理清单格式无效');return output[key];};
  const field=(value,max,required=false)=>{if(typeof value!=='string' || value.length>max || (required&&!value.trim()))throw new Error('整理字段格式无效');return clean(value,max);};
  const keys=values=>{if(values===undefined)return [];if(!Array.isArray(values)||values.length>40||values.some(k=>typeof k!=='string'||!k||k.length>100))throw new Error('关联编号无效');return [...new Set(values)];};
  const evidence=(item,prior=[])=>{
    const oldIds=new Set(prior.flatMap(i=>priorContext(i).sourceIds));
    if(!Array.isArray(item.sourceIds)||!item.sourceIds.length||item.sourceIds.some(id=>typeof id!=='string'||(!allowed.has(id)&&!oldIds.has(id)))||!item.sourceIds.some(id=>allowed.has(id)))throw new Error('整理来源无效：模型未引用本次有效来源，原记录保留；可手动重试');
    const matched=[...new Set(item.sourceIds)].filter(id=>allowed.has(id)).map(id=>allowed.get(id)),times=[...matched.map(s=>s.timestamp),...prior.flatMap(i=>[i.sourceFirstAt,i.sourceLastAt])].filter(t=>t&&Number.isFinite(Date.parse(t))).sort();
    return {sourceIds:[...new Set([...item.sourceIds,...oldIds])],sourceRef:[...new Set([...prior.map(s=>s.sourceRef),...matched.map(s=>s.sourceRef)].filter(Boolean).flatMap(s=>s.split('\n')))].join('\n').slice(0,4000),attachments:[...new Map([...prior.flatMap(s=>s.attachments || []),...matched.flatMap(s=>s.attachments || [])].map(a=>[JSON.stringify(a),a])).values()].slice(0,30),sourceFirstAt:times[0] || '',sourceLastAt:times.at(-1) || ''};
  };
  const previousFor=(item,rows,key,related)=>(rows||[]).filter(prior=>[prior[key],...prior[related]||[]].some(id=>[item[key],...item[related]||[]].includes(id)));
  // Old context is not fresh evidence. Ignore a rephrased old card rather
  // than applying unsupported changes or rejecting unrelated valid results.
  const contextKeys=new Set([...previousItems.flatMap(row=>[row.issueKey,...row.relatedIssueKeys||[]]),...(existing.requirements||[]).flatMap(row=>[row.requirementKey,...row.relatedRequirementKeys||[]]),...(existing.confirmations||[]).flatMap(row=>[row.confirmationKey,...row.relatedConfirmationKeys||[]])].filter(Boolean));
  const contextOnlyUpdate=(item,prior,key,related)=>Array.isArray(item.sourceIds)&&item.sourceIds.length>0&&!item.sourceIds.some(id=>allowed.has(id))&&prior.length>0&&item.sourceIds.every(id=>contextKeys.has(id)||prior.some(row=>[row[key],...row[related]||[],...priorContext(row).sourceIds].includes(id)));
  const items=list('items').map(i=>{
    const issueKey=field(i.issueKey,100,true),relatedIssueKeys=keys(i.relatedIssueKeys),identities=new Set([issueKey,...relatedIssueKeys]);
    const prior=previousItems.filter(p=>[p.issueKey,...(p.relatedIssueKeys || [])].some(key=>identities.has(key)));
    const exact=prior.find(p=>p.issueKey===issueKey),context=exact&&priorContext(exact);
    if(contextOnlyUpdate(i,prior,'issueKey','relatedIssueKeys'))return exact||null;
    // Some providers echo unchanged context despite the delta protocol. Restore the
    // validated original, including unshortened text, rather than rewriting it.
    if(context&&['title','action','result','status'].every(key=>i[key]===context[key])&&(i.cause===undefined||i.cause===context.cause)&&JSON.stringify(relatedIssueKeys)===JSON.stringify(context.relatedIssueKeys)&&(!i.sourceIds || Array.isArray(i.sourceIds)&&i.sourceIds.every(id=>context.sourceIds.includes(id))) )return exact;
    const origin=evidence(i,prior);
    if(!i.sourceIds.some(id=>allowed.has(id)&&!allowed.get(id).contextOnly))return null;
    return {...origin,issueKey,title:field(i.title,160,true),cause:field(i.cause || '',400),action:field(i.action || '',800),result:field(i.result || '',600),status:['已完成','进行中','未解决','待验证'].includes(i.status)?i.status:'进行中',relatedIssueKeys,turnIds:[...new Set(origin.sourceIds.filter(id=>id.startsWith('turn:')).map(id=>allowed.get(id)?.turnId || id.slice(5).replace(/:part:\d+$/,'')))]};
  }).filter(Boolean);
  const identities=new Set(items.flatMap(i=>[i.issueKey,...(i.relatedIssueKeys||[])]));
  for(const prior of previousItems)if(![prior.issueKey,...(prior.relatedIssueKeys || [])].some(key=>identities.has(key)))items.push(prior);
  const requirements=list('requirements').filter(i=>!contextOnlyUpdate(i,previousFor(i,existing.requirements,'requirementKey','relatedRequirementKeys'),'requirementKey','relatedRequirementKeys')).map(i=>({...evidence(i,previousFor(i,existing.requirements,'requirementKey','relatedRequirementKeys')),requirementKey:field(i.requirementKey,100,true),title:field(i.title,160,true),description:field(i.description || '',1000),status:i.status==='待确认'?'待确认':'已明确',questions:[],relatedRequirementKeys:keys(i.relatedRequirementKeys)}));
  const structuredIds=new Set([...sources,...existing.knownConfirmationSources||[]].filter(source=>source.structuredConfirmation).map(source=>source.id));
  const literal=documentConfirmations(sources,existing.knownConfirmationSources,existing.confirmations);
  const modelConfirmations=list('confirmations').filter(item=>!contextOnlyUpdate(item,previousFor(item,existing.confirmations,'confirmationKey','relatedConfirmationKeys'),'confirmationKey','relatedConfirmationKeys')).filter(item=>!item.sourceIds?.length||!item.sourceIds.every(id=>structuredIds.has(id)));
  const confirmations=[...modelConfirmations,...literal].map(i=>({...evidence(i,previousFor(i,existing.confirmations,'confirmationKey','relatedConfirmationKeys')),confirmationKey:field(i.confirmationKey,100,true),scenario:field(i.scenario,400,true),question:field(i.question,600,true),workaround:field(i.workaround || '',600),status:i.status==='已解决'?'已解决':'待确认',resolution:field(i.resolution || '',600),relatedConfirmationKeys:keys(i.relatedConfirmationKeys),requirementKeys:keys(i.requirementKeys)}));
  if(confirmations.some(i=>i.status==='已解决'&&!i.resolution))throw new Error('确认结果缺少结论');
  const points=new Map();for(const source of sources)if(source.confirmationPoint){const ids=points.get(source.confirmationPoint)||[];ids.push(source.id);points.set(source.confirmationPoint,ids);}
  let mergedConfirmations=mergeLinked(confirmations,'confirmationKey','relatedConfirmationKeys',existing.confirmations);
  const pointTheme=point=>sources.find(source=>source.confirmationPoint===point)?.structuredConfirmation?.anchor||point;
  const overmerged=mergedConfirmations.filter(item=>new Set([...points].filter(([,ids])=>ids.some(id=>item.sourceIds.includes(id))).map(([point])=>pointTheme(point))).size>1);
  if(overmerged.length&&!existing.allowPartialConfirmations)throw new Error('确认单不同编号问题被过度合并，原记录保留；请分别整理');
  mergedConfirmations=mergedConfirmations.filter(item=>!overmerged.includes(item));
  const pendingConfirmationPoints=[...points].filter(([,ids])=>!mergedConfirmations.some(item=>ids.some(id=>item.sourceIds.includes(id)))).map(([point])=>point);
  if(pendingConfirmationPoints.length&&!existing.allowPartialConfirmations)throw new Error('确认单存在未提炼的问题，原记录保留；请重试整理');
  return focus.result({items:mergeLinked(items,'issueKey','relatedIssueKeys',previousItems),requirements:mergeLinked(requirements,'requirementKey','relatedRequirementKeys',existing.requirements),confirmations:mergedConfirmations,pendingConfirmationPoints,overview:Object.fromEntries(['scene','requirements','progress','nextAction','blocker'].map(key=>[key,field(output.overview[key] || '',600)])),reportText:field(output.reportText,5000)});
}
module.exports={DailyDesk,localDate,yesterday,carryover,validate};
