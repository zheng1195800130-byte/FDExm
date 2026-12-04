import {esc, today, dateKey, dayLabel, currentProject, icon, badge, sizeLabel, fileMatches, visibleFiles, fileCategory, compareFiles, fileSearchMarkup, notify, request, materialScanStatus} from './shared.js';
import {renderMarkdown} from './markdown.js';
import {materialBrowser,materialTagsMarkup,folderMarkup,materialKey} from './material-browser.js';
import {createMeetingHistory} from './meetings.js';
import {releaseLogMarkup,bindReleaseLog} from './release-log.js';

const navigation = [ ['overview','项目概览','overview'], ['files','资料库','files'], ['requirements','需求清单','requirements'], ['records','工作记录','records'], ['reports','日报','reports'], ['codex','Codex 收录','codex'], ['meetings','会议纪要','microphone'] ];
let state={projects:[],settings:{}}, route='overview', fileQuery='', fileKind='', fileDate='', fileGroup='', recordDate=today(), reportDate=today(), codexDate=today(), codexResult=null;
let dailyBusy=false, uiDay=today();
let organizeMode='append';
let recordEndDate=recordDate,recordExporting=false;
const recordSingleDate=()=>recordDate&&recordDate===recordEndDate?recordDate:'';
const recordRangeError=()=>recordDate&&recordEndDate&&recordDate>recordEndDate?'开始日期不能晚于结束日期':'';
function recordQuery(p){const date=recordSingleDate();return {startDate:recordDate,endDate:recordEndDate,versionId:date?dailyVersion(p,date)?.id||'':''};}
const dailyVersionSelections=new Map();
const dailyVersionKey=(p,date)=>`${p.id}:${date}`;
const dailyVersionOptions=(p,date)=>p.dailyVersions?.[date]||p.dailyHistory?.[date]||[];
function dailyVersion(p,date){const versions=p.dailyHistory?.[date]||[],selected=dailyVersionSelections.get(dailyVersionKey(p,date));return versions.find(row=>row.id===selected)||versions.at(-1);}
function oldDailyVersion(p,date){const version=dailyVersion(p,date);return !!version&&version.id!==dailyVersionOptions(p,date).at(-1)?.id;}
function versionSelect(p,date){
  const versions=dailyVersionOptions(p,date),selected=dailyVersion(p,date);if(!versions.length)return '';
  return `<select id="daily-version" data-date="${esc(date)}" aria-label="选择已保存版本">${[...versions].reverse().map(row=>`<option value="${esc(row.id)}" ${row.id===selected.id?'selected':''}>${esc(requirementTime(row.savedAt))} · 第 ${row.number} 版${row.legacy?' · 历史档案':''}</option>`).join('')}</select>`;
}
function dailyViewProject(p,date){
  const version=dailyVersion(p,date);if(!version)return p;
  return {...p,records:version.records,reports:version.report?[version.report]:[],requirements:version.requirements,requirementConfirmations:version.confirmations,
    dailyDesk:{...p.dailyDesk,days:{...p.dailyDesk?.days,[date]:{...p.dailyDesk?.days?.[date],digest:version.digest}}}};
}
let reportDrafts=new Map(), reportGenerated=new Map(), reportPending=new Map(), reportModes=new Map(), modalSubmit=null, modalTest=null, modalReturnFocus=null, codexUpdated=false, originalOpen=false, originalLoading=false;
const codexDateSelections=new Map();
let codexContext='',originalRequestToken=0;
const materialScans=new Map();
const materialFolders=new Map();let fileTag='';
let deferredMaterialView=false;
let refreshSequence=0, renderedViewKey='';
const $=id=>document.getElementById(id);
const project=()=>currentProject(state);
const meetingHistory=createMeetingHistory({workspace:$('workspace'),summaryDestination:meetingSummaryDestination});
const cycleName=p=>(p.cycles||[]).find(c=>c.id===p.activeCycleId)?.name || '首次交付';
const actionButton=(action,label,iconName,extra='',variant='')=>`<button class="btn ${variant}" data-action="${action}" ${extra}>${iconName?icon(iconName,16):''}${esc(label)}</button>`;
const empty=(title,description,button='',iconName='files')=>`<div class="empty-state"><div class="empty-icon">${icon(iconName,27)}</div><h3>${esc(title)}</h3><p>${esc(description)}</p>${button}</div>`;
const heading=(tag,title,description,actions='',titleActions='')=>`<div class="page-heading"><div><div class="eyebrow">${esc(tag)}</div>${titleActions?`<div class="heading-title-row"><h1>${esc(title)}</h1>${titleActions}</div>`:`<h1>${esc(title)}</h1>`}${description?`<p>${esc(description)}</p>`:''}</div><div class="heading-actions">${actions}</div></div>`;
const materialRefreshButton=(variant='')=>actionButton('scan',materialScans.get(project()?.id)?.running?'刷新中…':'刷新资料','refresh',`aria-busy="${!!materialScans.get(project()?.id)?.running}" ${materialScans.get(project()?.id)?.running?'disabled':''} title="重新读取当前项目目录中的新增和修改文件"`,variant+' material-refresh');
function materialScanMarkup(p){const value=materialScanStatus(p,materialScans.get(p.id));return `<div id="material-scan-status" class="material-scan-status ${value.warning?'warning':''}" role="status" aria-live="polite">${esc(value.text)}</div>`;}
function updateMaterialScanUI(){
  const p=project(),scan=materialScans.get(p?.id)||{},busy=!!scan.running;
  for(const button of document.querySelectorAll('[data-action="scan"]')){button.disabled=busy;button.setAttribute('aria-busy',String(busy));button.innerHTML=icon('refresh',16)+(busy?'刷新中…':'刷新资料');}
  const label=$('material-scan-status');if(label&&p){const value=materialScanStatus(p,scan);label.textContent=value.text;label.classList.toggle('warning',value.warning);}
}
async function refreshMaterials(){
  const p=project();if(!p||materialScans.get(p.id)?.running)return;
  materialScans.set(p.id,{running:true});updateMaterialScanUI();
  try{const result=await request('project:scan',{id:p.id,force:true});await refresh(!$('form-dialog').open&&!$('preview-dialog').open);materialScans.delete(p.id);notify(result.scanWarning?'部分资料未更新，请检查关联目录':'资料已刷新',!!result.scanWarning);}
  catch(error){materialScans.set(p.id,{error:error.message||String(error)});throw error;}
  finally{updateMaterialScanUI();}
}
function renderDeferredMaterials(){if(deferredMaterialView&&!$('form-dialog').open&&!$('preview-dialog').open&&project()){deferredMaterialView=false;render();}}
const fileToken=f=>{const ext=(f.ext||f.name?.split('.').pop()||'FILE').replace('.','');const type=/png|jpg|jpeg|gif|webp|svg/i.test(ext)?'image':/pdf/i.test(ext)?'pdf':/js|ts|py|json|html|css/i.test(ext)?'code':'';return `<span class="file-token ${type}">${esc(ext.slice(0,5))}</span>`;};
const safeFiles=visibleFiles;
const sortedRecords=p=>[...(p.records||[])].sort((a,b)=>String(b.date).localeCompare(String(a.date))||String(b.updatedAt||b.createdAt).localeCompare(String(a.updatedAt||a.createdAt)));
const sourceText=value=>typeof value==='string'?value:Array.isArray(value)?value.map(sourceText).join('\n'):value?.path ? `${value.path}${value.description?` — ${value.description}`:''}` : value?.label||value?.text||value?.description||'';
const automaticRecord=r=>r?.managedBy==='codex-auto'||r?.autoGenerated===true;
const summaryFor=(p,date)=>(p.codex?.dailySummaries||[]).find(summary=>summary.date===date);
const issueKeys=item=>new Set([item?.issueKey,...(Array.isArray(item?.relatedIssueKeys)?item.relatedIssueKeys:[])].filter(key=>typeof key==='string'&&key));
const summaryDismissed=(p,date,item)=>{const keys=issueKeys(item);return (p.codex?.summaryDismissals||[]).some(entry=>entry.threadId===p.codex?.threadId&&entry.date===date&&keys.has(entry.issueKey));};
const summaryRecordFor=(p,date,item)=>{const keys=issueKeys(item),priority=record=>(record.manual?4:0)+(record.confirmed?2:0)+(!automaticRecord(record)?1:0);return (p.records||[]).filter(record=>record.date===date&&keys.has(record.issueKey)).sort((a,b)=>priority(b)-priority(a)||String(b.updatedAt||b.createdAt||'').localeCompare(String(a.updatedAt||a.createdAt||'')))[0];};
const brief=(text,length=150)=>{const value=String(text||'').replace(/\s+/g,' ').trim();return value.length>length?value.slice(0,length)+'…':value;};
const validDate=value=>typeof value==='string'&&/^\d{4}-\d{2}-\d{2}$/.test(value);
const historyFor=p=>p.codex?.history?.threadId===p.codex?.threadId?p.codex.history:null;
const codexWorkDates=p=>[...new Set([...(historyFor(p)?.dates||[]),...(p.codex?.dailySummaries||[]).map(summary=>summary.date)].filter(validDate))].sort((a,b)=>b.localeCompare(a));
function resetOriginalConversation(){codexResult=null;codexUpdated=false;originalOpen=false;originalLoading=false;originalRequestToken++;}
function syncCodexDate(p){
  const context=p?`${p.id}:${p.codex?.threadId||''}`:'';
  if(context!==codexContext){codexContext=context;codexDate=codexDateSelections.get(context)||today();resetOriginalConversation();}
  if(!p||codexDateSelections.has(context))return;
  const date=today();
  if(date!==codexDate){codexDate=date;resetOriginalConversation();}
}
function selectCodexDate(date){if(!validDate(date))return;codexDateSelections.set(codexContext,date);if(date!==codexDate){codexDate=date;resetOriginalConversation();}}
function stateRequest(){
  const payload={view:route};
  if(route==='records')Object.assign(payload,{startDate:recordDate,endDate:recordEndDate});
  if(route==='reports')payload.date=reportDate;
  if(['records','reports','requirements'].includes(route))payload.versions=Object.fromEntries(dailyVersionSelections);
  if(route==='codex')payload.codexDates=Object.fromEntries(codexDateSelections);
  return payload;
}
async function refresh(renderView=true){
  const sequence=++refreshSequence;
  const focusId=document.activeElement?.id, selectionStart=document.activeElement?.selectionStart, selectionEnd=document.activeElement?.selectionEnd, scrollY=window.scrollY;
  const payload=stateRequest(),viewKey=JSON.stringify(payload),workspace=$('workspace');
  if(renderView&&viewKey!==renderedViewKey)workspace.inert=true;
  const priorProjectId=project()?.id;let next;
  try{next=await request('state',payload);}catch(error){if(sequence!==refreshSequence)return;workspace.inert=false;throw error;}
  if(sequence!==refreshSequence)return;
  state=next;
  $('add-project').hidden=!!state.obsidian;
  document.querySelector('.project-manage').hidden=!!state.obsidian;
  $('topbar-model-action').hidden=!!state.obsidian;
  const p=project();if(priorProjectId&&p?.id!==priorProjectId){fileQuery='';fileKind='';fileDate='';fileGroup='';fileTag='';}
  syncCodexDate(p);
  $('project-select').innerHTML=state.projects.length ? state.projects.map(p=>`<option value="${esc(p.id)}">${esc(p.name)}</option>`).join(''):'<option value="">'+(state.archivedProjects?.length?'暂无关注项目':'尚未关联项目')+'</option>';
  if(p) $('project-select').value=p.id;
  $('breadcrumb-project').textContent=p?.name||'我的项目';
  renderNavigation();
  workspace.inert=false;
  if(renderView){deferredMaterialView=false;render();renderedViewKey=viewKey;const focused=focusId&&$(focusId);if(focused){focused.focus({preventScroll:true});if(typeof selectionStart==='number'&&typeof focused.setSelectionRange==='function'&&!['date','number','checkbox','radio'].includes(focused.type))focused.setSelectionRange(selectionStart,selectionEnd);}window.scrollTo({top:scrollY});}
  else if(['files','overview'].includes(route))deferredMaterialView=true;
}
async function refreshHistoryView(focusId=''){
  try{await refresh();if(focusId)$(focusId)?.focus({preventScroll:true});}
  catch(error){notify(error.message||String(error),true);}
}
function renderNavigation(){
  const p=project();
  const counts={files:p?.materialCount??safeFiles(p).length,requirements:p?.openRequirementCount??p?.requirements?.filter(r=>r.status!=='已完成').length,records:p?.todayRecordCount??p?.records?.filter(r=>r.date===today()).length};
  const items=state.obsidian?navigation.filter(([id])=>id==='overview'||id==='files'):navigation.filter(([id])=>id!=='meetings'||state.meetingsAvailable);
  $('navigation').innerHTML=items.map(([id,label,glyph])=>{const count=counts[id];return `<button class="nav-item ${route===id?'active':''}" data-route="${id}" ${route===id?'aria-current="page"':''}>${icon(glyph,19)}<span>${label}</span>${count?`<span class="nav-count">${count}</span>`:''}</button>`;}).join('');
}
function renderGlobalActions(){
  const menu=$('global-actions');if(!menu)return;
  if(state.obsidian){menu.innerHTML=actionButton('data-open','打开 Obsidian 项目目录','files','','global-action');return;}
  const disabled=dailyBusy||!state.projects.length;
  menu.innerHTML=`<div class="global-actions-label">全部项目</div>${actionButton('daily-all',dailyBusy?'整理中…':'整理今天全部项目','refresh',`${disabled?'disabled':''} aria-busy="${dailyBusy}"`,'global-action')}${actionButton('daily-report-all','全部项目日报','reports',!state.projects.length?'disabled':'','global-action')}${actionButton('summary-preset','模型整理预设','edit','','global-action')}${actionButton('material-settings','资料展示设置','files','','global-action')}${actionButton('local-data','本地数据','files','','global-action')}`;
}
function dailyStatusText(p,date){
  const day=p.dailyDesk?.days?.[date]||{},saved=day.organizedAt||summaryFor(p,date)?.updatedAt;
  const last=saved?`上次成功整理 ${requirementTime(saved)}`:'',pending=day.unprocessedCount||0;
  const coverage=day.threadCount?` · ${day.threadCount} 个会话 · ${day.count||0} 轮对话`:'',warning=(day.unfinishedCount?` · ${day.unfinishedCount} 轮对话尚未结束，结束后可再次整理`:'')+(day.captureWarning?` · ${brief(day.captureWarning,160)}`:'');
  if(dailyBusy||day.status==='running')return '正在读取对话和保存成果，已有内容保留。';
  if(day.status==='error')return `本次整理未完成：${brief(day.message||'请稍后手动重试',150)}。${last?last+'，显示上次保存内容。':'已有记录保留。'}`;
  if(saved)return `${last}${coverage}${pending?` · 上次收录还有 ${pending} 项待整理`:''}${day.partial?' · 部分原文未完整收录或已缩略':''}${warning}`;
  return `${date} · ${day.count||0} 轮已收录${day.threadCount?` · ${day.threadCount} 个会话`:''}。追加更新时会检查最近 7 天的漏记。${warning}`;
}
function render(){
  renderGlobalActions();
  const p=project();
  if(state.obsidian){
    if(!p){$('workspace').innerHTML=empty('暂无 Obsidian 项目','在项目目录下为每个项目建一个文件夹。');return;}
    if(route==='files')renderFiles(p);
    else $('workspace').innerHTML=heading('OBSIDIAN',p.name,'',actionButton('open-directory','打开项目目录','files'))+
      (p.markdown?`<section class="panel panel-body markdown-body">${renderMarkdown(noteBody(p.markdown))}</section>`:
        empty('暂无项目概览','在 Obsidian 的项目文件夹内建立「项目概览.md」。',actionButton('open-directory','打开项目目录','files')));
    return;
  }
  if(!p){renderWelcome();return;}
  ({overview:renderOverview,files:renderFiles,requirements:renderRequirements,records:renderRecords,reports:renderReports,codex:renderCodex,meetings:renderMeetings}[route]||renderOverview)(p);
  if(route==='overview') {
    const date=today(),day=p.dailyDesk?.days?.[date]||{},rem=p.carryover||[],overview=p.dailyDesk?.overview;
    const savedDate=p.dailyDesk?.overviewDate,savedAt=savedDate&&p.dailyDesk?.days?.[savedDate]?.organizedAt;
    const bar=`<section class="panel daily-organizer" aria-label="项目摘要"><div class="daily-organizer-head"><div><strong>项目摘要</strong>${savedDate?`<p>最近成功整理：${esc(savedAt?requirementTime(savedAt):savedDate)}</p>`:''}</div></div><p class="daily-inline-status ${day.status==='error'?'error':''}" role="status" aria-live="polite">${esc(dailyStatusText(p,date))}</p>${overview?`<dl class="daily-overview">${[['scene','场景'],['requirements','要求'],['progress','当前进展'],['nextAction','下一步'],['blocker','卡点']].filter(([key])=>overview[key]).map(([key,label])=>`<div><dt>${label}</dt><dd>${esc(overview[key])}</dd></div>`).join('')}</dl>`:'<p class="muted">整理后显示业务场景、主要要求和当前进展。</p>'}${rem.length?`<details class="daily-reminders"><summary>待办与卡点 · ${rem.length} 项</summary><ul>${rem.map(r=>`<li><span class="muted">${esc(r.type)}${r.date?' · '+esc(r.date):''}</span> ${esc(r.text)}</li>`).join('')}</ul></details>`:''}</section>`;
    $('workspace').firstElementChild?.insertAdjacentHTML('afterend',bar);
  }
  if(state.recoveryWarning)$('workspace').insertAdjacentHTML('afterbegin',`<div class="notice warning">${esc(state.recoveryWarning)}</div>`);
}
function renderMeetings(p){
  $('workspace').innerHTML=heading('MEETINGS','会议纪要','',actionButton('record-meeting','录制会议','microphone','','primary'))+
    '<section data-meeting-history><div class="meeting-page-error" role="alert"></div><div class="meeting-history-grid"><aside class="panel meeting-history-archive"><h2>历史会议</h2><div class="meeting-history-list" aria-label="项目历史会议"></div></aside><section class="panel meeting-history-detail" aria-label="会议详情"></section></div></section>';
  meetingHistory.mount(p);
}
function meetingSummaryDestination(){
  const model=state.modelSettings||{};
  if(!model.enabled || (model.keyRequired&&!model.keyConfigured))return null;
  return {provider:model.provider,baseUrl:model.baseUrl,model:model.model};
}
function renderWelcome(){
  if(state.archivedProjects?.length){$('workspace').innerHTML=heading('PROJECT OVERVIEW','暂无关注项目','')+empty('项目已归档','可在管理项目中恢复查看历史记录。',actionButton('manage-projects','管理项目',null,'','primary'));return;}
  $('workspace').innerHTML=`<div class="welcome"><div class="welcome-hero"><div><div class="eyebrow">A QUIETER WAY TO WORK</div><h1>工作照常进行，<br><em>记录自然归位。</em></h1><p class="welcome-intro">关联客户资料与开发目录。让分散的信息，成为清晰的需求、工作记录和项目进度。</p>${actionButton('new-project','关联第一个项目','plus','','primary')}<p class="subtext">保留你在 Codex 中的工作习惯。</p></div><div class="welcome-art" aria-hidden="true"><div class="art-label">一个项目 · 两个目录</div><div class="art-file">${icon('files',25)}<div>原始资料<small>只读关联，随时查找</small></div></div><div class="art-file">${icon('codex',25)}<div>项目开发<small>关注成果与有效变化</small></div></div><div class="art-file">${icon('records',25)}<div>FDE 管理档案<small>资料索引、需求、每日记录</small></div></div></div></div><div class="welcome-foot"><div>${icon('search',23)}<h3>资料触手可及</h3><p>检索名称、用途和已提取正文，快速复制文件或路径。</p></div><div>${icon('records',23)}<h3>只记有效工作</h3><p>多轮处理归到同一事项，跨天保留进展，日报简洁可读。</p></div><div>${icon('flag',23)}<h3>下一步有迹可循</h3><p>看清当前阶段、剩余事项和阻塞，不用猜测完成百分比。</p></div></div></div>`;
}
function renderOverview(p){
  const reqs=p.requirements||[], recs=p.records||[], deliveries=p.deliveries||[], date=today();
  const materialCount=p.materialCount??safeFiles(p).length, openRequirements=p.openRequirementCount??reqs.filter(r=>r.status!=='已完成').length;
  const pendingRequirements=p.pendingRequirementCount??reqs.filter(r=>r.status==='待确认').length;
  const todayRecords=p.todayRecordCount??recs.filter(r=>r.date===date).length, confirmedRecords=p.confirmedTodayRecordCount??recs.filter(r=>r.date===date&&r.confirmed).length;
  const running=dailyBusy||p.dailyDesk?.days?.[today()]?.status==='running';
  $('workspace').innerHTML=heading('PROJECT OVERVIEW',p.name,'',actionButton('edit-project','编辑项目','edit'),`<select id="organize-mode" aria-label="整理方式" ${running?'disabled':''}><option value="append" ${organizeMode==='append'?'selected':''}>追加更新</option><option value="replace" ${organizeMode==='replace'?'selected':''}>重新整理当天</option></select>`+actionButton('daily-current',running?'整理中…':'整理当前项目','refresh',running?'disabled':'','primary overview-organize'))+
  `<div class="overview-grid overview-compact"><div><div class="stats-row"><div class="stat"><div class="stat-meta">${icon('files',17)}<span>资料索引</span></div><div class="stat-value">${materialCount}</div><div class="stat-title">原始与补充资料、成果</div></div><div class="stat"><div class="stat-meta">${icon('requirements',17)}<span>需求事项</span></div><div class="stat-value">${openRequirements}</div><div class="stat-title">${pendingRequirements} 项待确认</div></div><div class="stat"><div class="stat-meta">${icon('records',17)}<span>今日记录</span></div><div class="stat-value">${todayRecords}</div><div class="stat-title">${confirmedRecords} 项已确认</div></div></div></div><div><section class="panel overview-directories"><div class="panel-head"><div><h2>关联目录</h2>${materialScanMarkup(p)}</div>${materialRefreshButton('small')}</div><div class="panel-body">${[['source','原始资料',p.sourceDir],['dev','项目开发',p.devDir],['management','管理档案',p.managementDir||state.dataDir||state.settings?.dataDir||'由 FDE Desk 在本机维护']].map(([kind,label,path])=>`<div class="directory-item"><div class="directory-title">${esc(label)}${kind==='source'?'<span class="badge neutral">只读关联</span>':''}</div><div class="directory-path">${esc(path)}</div>${kind==='dev'&&p.indexArtifacts!==false&&p.artifactDir&&p.artifactDir!==p.devDir?`<div class="directory-path">成果关注：${esc(p.artifactDir)}</div>`:''}<div class="directory-operations"><button class="link-btn" data-action="open-directory" data-kind="${kind}">打开目录</button><button class="link-btn" data-action="copy-directory" data-kind="${kind}">复制路径</button></div></div>`).join('')}</div></section></div><section class="panel span-full"><div class="panel-head"><div><h2>交付记录</h2><div class="caption">开发完成、自测通过和客户验收分别确认</div></div>${actionButton('new-delivery','记录交付','plus','','small')}</div><div class="panel-body">${deliveries.length?[...deliveries].reverse().map(d=>`<div class="delivery-row"><div class="actions"><strong>${esc(d.version||d.name||'版本交付')}</strong>${badge(d.status||'已交付')}<span class="small-text muted">${dayLabel(d.date||d.createdAt)}</span></div><p>${esc(d.description||d.summary||'')}</p>${d.path||d.sourceRef?`<div class="directory-path">${esc(d.path||d.sourceRef)}</div>`:''}</div>`).join(''):'<div class="empty-inline">尚未记录交付。完成第一版交付时，记下版本与待验证事项。</div>'}</div></section></div>`;
}
function renderFiles(p){
  if(state.obsidian){
    $('workspace').innerHTML=heading('OBSIDIAN','资料库','',materialRefreshButton())+
      `<div class="toolbar"><div class="search-box">${icon('search',18)}<input id="file-search" type="search" value="${esc(fileQuery)}" placeholder="搜索文件名或目录" aria-label="搜索资料"></div></div><div id="material-location"></div><div id="file-results"></div>`;
    renderFileRows(p);
    return;
  }
  $('workspace').innerHTML=heading('MATERIAL LIBRARY','资料库','',materialRefreshButton()+actionButton('paste-material','粘贴收录','copy')+actionButton('add-files','导入补充资料','upload','','primary'))+
  `${materialScanMarkup(p)}<div class="toolbar"><div class="search-box">${icon('search',18)}<input id="file-search" type="search" value="${esc(fileQuery)}" placeholder="搜索文件名、用途、正文… 多词用空格分开" aria-label="搜索资料"></div><div class="filters"><select id="file-group" aria-label="文件类别"><option value="">全部格式</option>${['文档','表格','图片','压缩包','其他'].map(k=>`<option ${fileGroup===k?'selected':''}>${k}</option>`).join('')}</select><select id="file-kind" aria-label="资料类型"><option value="">全部类型</option>${['原始资料','补充资料','开发成果'].map(k=>`<option ${fileKind===k?'selected':''}>${k}</option>`).join('')}</select><input id="file-date" type="date" value="${esc(fileDate)}" aria-label="按日期筛选" title="按日期筛选"></div></div>${p.scanWarning?`<div class="notice warning">${esc(p.scanWarning)}</div>`:''}<div class="material-browser-controls"><select id="file-tag" aria-label="资料标签"><option value="">全部标签</option></select></div><div id="material-location"></div><div id="file-results"></div><div class="drop-zone" id="drop-zone">${icon('upload',17)} 将文件拖到工作台，复制收录到当前项目的补充资料</div>`;
  renderFileRows(p);
}
function renderFileRows(p=project()){
  if(!$('file-results')||!p)return;
  const browser=materialBrowser(p,materialFolders.get(p.id),fileQuery,fileGroup,fileTag);materialFolders.set(p.id,browser.key);
  const all=browser.all,files=browser.files.filter(f=>(!fileKind||f.kind===fileKind)&&(!fileDate||dateKey(f.importedAt||f.createdAt||f.mtime||'')===fileDate));
  const folders=browser.folders.filter(f=>!fileKind||f.kind===fileKind);
  if(state.obsidian){
    $('material-location').innerHTML=browser.breadcrumbs;
    const directories=folders.map(folder=>`<article class="material-folder"><div class="material-folder-main">${icon('files',23)}<button class="file-name" data-material-folder="${esc(materialKey(folder))}">${esc(folder.root?p.name:folder.name)}</button></div></article>`).join('');
    const notes=files.map(file=>`<article class="material-folder"><div class="material-folder-main">${fileToken(file)}<button class="file-name" data-action="preview-file" data-file="${esc(file.id)}" title="${esc(file.relativePath)}">${esc(file.name)}</button></div></article>`).join('');
    $('file-results').innerHTML=directories||notes?`<div class="material-folder-grid">${directories}${notes}</div>`:empty('暂无资料','');
    return;
  }
  if($('file-tag'))$('file-tag').innerHTML='<option value="">全部标签</option>'+browser.tagLabels.map(tag=>`<option ${tag===fileTag?'selected':''}>${esc(tag)}</option>`).join('');
  if($('material-location'))$('material-location').innerHTML=browser.breadcrumbs+materialTagsMarkup(browser.currentFolder||{});

  $('file-results').innerHTML=(folders.length?`<div class="material-folder-grid">${folders.map(folder=>folderMarkup(folder)).join('')}</div>`:'')+(files.length?`<div class="table-container"><table class="file-table"><colgroup><col class="file-col-name"><col class="file-col-kind"><col class="file-col-date"><col class="file-col-actions"></colgroup><thead><tr><th>文件与用途</th><th>类型</th><th class="date-col">资料日期</th><th>快捷操作</th></tr></thead><tbody>${files.map(f=>`<tr><td><div class="file-name-cell">${fileToken(f)}<div class="min-zero"><button class="file-name" data-action="preview-file" data-file="${esc(f.id)}">${esc(f.name)}</button><div class="file-description">${esc(f.description||'尚未添加用途介绍')}</div>${materialTagsMarkup(f)}${fileSearchMarkup(f,fileQuery)}<span class="file-path" title="${esc(f.path)}">${esc(f.path)}</span>${f.missing?'<span class="badge danger">源文件不存在</span>':''}</div></div></td><td>${badge(f.kind||'资料')}<div class="list-meta">${sizeLabel(f.size)}</div></td><td class="date-col"><span class="small-text muted">${dayLabel(f.importedAt||f.createdAt||f.mtime)}</span></td><td><div class="file-actions">${actionButton('copy-file-path','路径','copy',`data-file="${esc(f.id)}"`,'small')}${actionButton('copy-file','文件',null,`data-file="${esc(f.id)}"`,'small')}${actionButton('edit-file','介绍','edit',`data-file="${esc(f.id)}"`,'small')}${actionButton('material-edit-tags','标签',null,`data-target="${esc(f.targetId)}"`,'small')}${actionButton('open-file','打开',null,`data-file="${esc(f.id)}"`,'small')}</div></td></tr>`).join('')}</tbody></table><div class="files-footer"><span>${files.length} 份资料${all.length!==files.length?` / 共 ${all.length} 份`:''}</span><span>原件不移动 · 本机索引</span></div></div>`:empty(all.length?'没有匹配的资料':'把资料放在手边',all.length?'可用空格分开关键词，或清除格式、类型与日期筛选。':'点击刷新索引读取关联目录，或导入客户后续补充的文件。',actionButton('scan','刷新关联目录','refresh')));
  if(folders.length&&!files.length)$('file-results').innerHTML=`<div class="material-folder-grid">${folders.map(folder=>folderMarkup(folder)).join('')}</div>`;
}
const requirementQuestions=items=>(items||[]).flatMap(item=>(Array.isArray(item.questions)?item.questions:[]).filter(text=>typeof text==='string'&&text.trim()).map(text=>({text:text.trim(),item})));
const requirementTimestamp=value=>typeof value==='string'&&value.trim()?Date.parse(value):NaN;
const confirmationQuestion=value=>String(value||'').trim().replace(/\s+/g,' ').toLowerCase();
function requirementTimeParts(value){
  const time=requirementTimestamp(value);if(!Number.isFinite(time))return null;
  return Object.fromEntries(new Intl.DateTimeFormat('en-CA',{timeZone:'Asia/Shanghai',year:'numeric',month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',hourCycle:'h23'}).formatToParts(new Date(time)).map(part=>[part.type,part.value]));
}
function requirementTime(value){const parts=requirementTimeParts(value);return parts?`${parts.year}-${parts.month}-${parts.day} ${parts.hour}:${parts.minute}`:'';}
function requirementAfterInput(value){return requirementTime(value).slice(0,10);}
function requirementAfterISO(value){
  if(!value)return '';
  const parts=/^(\d{4})-(\d{2})-(\d{2})$/.exec(value);if(!parts)throw new Error('请选择有效的日期。');
  const iso=new Date(Date.UTC(+parts[1],+parts[2]-1,+parts[3],-8)).toISOString();
  if(requirementAfterInput(iso)!==value)throw new Error('请选择有效的日期。');return iso;
}
function requirementDate(p){return p.requirementsDateMode==='all'?'':p.requirementsDateMode==='date'?requirementAfterInput(p.requirementsAfter):today();}
function requirementItemDate(item){return requirementAfterInput(item.sourceLastAt)||(validDate(item.organizedDate)?item.organizedDate:'');}
function requirementView(p){
  const date=requirementDate(p),version=date&&dailyVersion(p,date),source=version?dailyViewProject(p,date):p;
  const allItems=source.requirements||[],allConfirmations=(Array.isArray(source.requirementConfirmations)?source.requirementConfirmations:[]).filter(item=>item&&typeof item.question==='string'&&item.question.trim());
  const filtered=!!date,matches=item=>!!version||!filtered||requirementItemDate(item)===date;
  const items=allItems.filter(matches),knownQuestions=new Set(allConfirmations.map(item=>confirmationQuestion(item.question)));
  const questions=requirementQuestions(items).filter(({text})=>!knownQuestions.has(confirmationQuestion(text)));
  const confirmations=allConfirmations.filter(matches),active=confirmations.filter(item=>item.status!=='已解决'),resolved=confirmations.filter(item=>item.status==='已解决');
  const undated=[...allItems,...allConfirmations].filter(item=>!requirementItemDate(item)).length;
  return {items,questions,active,resolved,filtered,undated,date};
}
function requirementTimeMarkup(item){const time=requirementTime(item.sourceLastAt);return `<div class="requirement-source-time">${time?`Codex 对话 · ${esc(time)}`:validDate(item.organizedDate)?`资料整理 · ${esc(item.organizedDate)}`:'暂无对话时间'}</div>`;}
function requirementSourceMarkup(p,item){
  const ids=(Array.isArray(item.sourceIds)?item.sourceIds:[]).filter(value=>typeof value==='string'),refs=sourceText(item.sourceRef).split('\n').map(value=>value.trim()).filter(Boolean);
  const files=(p.files||[]).filter(file=>ids.some(id=>id===file.id||id.startsWith(`file:${file.id}:`))||refs.includes(file.path)||refs.includes(file.originalPath));
  const names=[...new Set([...files.map(file=>file.name),...refs.map(ref=>/^codex[:\s]|#turn=/i.test(ref)?'Codex 业务沟通':ref.split(/[\\/]/).pop()).filter(Boolean)])];
  const description=names.length?names.slice(0,2).join('、')+(names.length>2?` 等 ${names.length} 项`:''):item.managedBy==='requirements-auto'?'来源待补充':'人工补充';
  const firstTime=requirementTime(item.sourceFirstAt),details=[...new Set([...(firstTime?[`首次 Codex 对话：${firstTime}`]:[]),...refs,...files.map(file=>file.originalPath||file.path),...(Array.isArray(item.attachments)?item.attachments:[]).map(sourceText)].filter(Boolean))].join('\n');
  return `<div class="requirement-source-brief">${icon('link',12)}<span>来源：${esc(brief(description,120))}</span></div>${details?`<details class="requirement-sources"><summary>查看来源依据</summary><div class="source-line">${esc(details)}</div></details>`:''}`;
}
function confirmationMarkup(p,item,resolved=false){
  const keys=Array.isArray(item.requirementKeys)?item.requirementKeys:[],related=(p.requirements||[]).filter(requirement=>keys.includes(requirement.requirementKey)).map(requirement=>requirement.title);
  return `<article class="requirement-confirmation ${resolved?'resolved':'requirement-question'}" data-confirmation="${esc(item.id)}"><div class="confirmation-content">${requirementTimeMarkup(item)}<dl class="confirmation-fields"><div><dt>场景</dt><dd class="confirmation-scenario">${esc(item.scenario||'场景尚未补充')}</dd></div>${item.workaround?`<div><dt>临时处理</dt><dd class="confirmation-workaround">${esc(item.workaround)}</dd></div>`:''}<div><dt>${resolved?'确认事项':'待确认'}</dt><dd class="confirmation-question">${esc(item.question)}</dd></div>${resolved&&item.resolution?`<div><dt>确认结果</dt><dd class="confirmation-resolution">${esc(item.resolution)}</dd></div>`:''}</dl>${related.length?`<div class="confirmation-related">对应需求：${esc(related.join('、'))}</div>`:''}${requirementSourceMarkup(p,item)}</div><button class="link-btn" data-action="edit-requirement-confirmation" data-confirmation="${esc(item.id)}" aria-label="编辑 ${esc(brief(item.scenario||item.question,80))}">编辑</button></article>`;
}
function renderRequirements(p){
  p=dailyViewProject(p,requirementDate(p));
  const view=requirementView(p),{items,questions,active,resolved}=view;
  const modelReady=state.modelSettings?.enabled&&(state.modelSettings?.keyConfigured||state.modelSettings?.keyRequired===false);
  const running=dailyBusy||p.dailyDesk?.days?.[today()]?.status==='running';
  const hasMaterials=p.hasRequirementMaterials??safeFiles(p).some(file=>['原始资料','补充资料'].includes(file.kind)),hasInput=hasMaterials||!!p.codex?.threadId;
  $('workspace').innerHTML=heading('REQUIREMENTS','需求清单','',actionButton('copy-requirements','复制需求摘要','copy',items.length||questions.length||active.length?'':'disabled','primary'))+
  `<div class="requirement-time-filter"><label for="requirement-after">日期 <input id="requirement-after" type="date" value="${esc(view.date)}"></label>${historySelect('requirement-history',[...new Set([...(p.requirementHistoryDates??Object.keys(p.dailyHistory||{})),...[...(p.requirements||[]),...(p.requirementConfirmations||[])].map(requirementItemDate).filter(Boolean)])].sort((a,b)=>b.localeCompare(a)),view.date)}${actionButton('today-requirement-filter','当日',null,'',p.requirementsDateMode!=='date'&&p.requirementsDateMode!=='all'?'small active':'small')}${actionButton('clear-requirement-filter','全部日期',null,'',!view.filtered?'small active':'small')}${view.undated?`<button id="requirement-undated" class="link-btn" data-action="clear-requirement-filter">无日期 ${view.undated}</button>`:''}</div>`+
  `<section class="panel requirement-section" aria-labelledby="requirement-business-title"><div class="panel-head requirement-section-head"><div><h2 id="requirement-business-title">业务需求 <span>${items.length}</span></h2></div><button class="link-btn" data-action="new-requirement">${icon('plus',13)}补充需求</button></div>`+
  (items.length?`<div class="requirement-list panel-body requirement-scroll" role="region" aria-label="业务需求列表" tabindex="0">${items.map((r,i)=>`<article class="requirement-card" data-requirement="${esc(r.id)}"><div class="requirement-head"><div><h3>${esc(r.title)}</h3></div><div class="actions">${badge(r.status)}<button class="link-btn" data-action="edit-requirement" data-item="${esc(r.id)}" aria-label="编辑 ${esc(r.title)}">编辑 ${icon('edit',13)}</button></div></div><p class="description">${esc(r.description||'暂无补充说明')}</p>${requirementTimeMarkup(r)}${requirementSourceMarkup(p,r)}</article>`).join('')}</div>`:view.filtered?empty('当日暂无业务需求','','','requirements'):empty(!hasInput?'先补充业务资料':running?'正在整理业务需求':!modelReady?'先配置整理模型':'等待业务需求整理',!hasInput?'提供客户业务资料，或关联包含初次业务沟通的 Codex 会话。':running?'整理完成后会自动显示，无需手动填写。':!modelReady?'请在顶部模型设置中配置整理模型。':'在项目概览点击整理当前项目后，需求会显示在这里。',!hasInput?actionButton('add-files','补充资料','upload','','small')+actionButton('bind-codex','关联会话','link','','small'):'','requirements'))+`</section>`+
  `<section id="requirement-questions" class="panel requirement-questions" aria-labelledby="requirement-questions-title"><div class="panel-head"><h2 id="requirement-questions-title">待确认问题 <span>${questions.length+active.length}</span></h2></div><div class="panel-body requirement-scroll" role="region" aria-label="待确认问题列表" tabindex="0">${active.map(item=>confirmationMarkup(p,item)).join('')}${questions.map(({text,item})=>`<div class="requirement-question" data-requirement="${esc(item.id)}"><div><p>${esc(text)}</p><span>对应需求：${esc(item.title)}</span>${requirementTimeMarkup(item)}</div><button class="link-btn" data-action="edit-requirement" data-item="${esc(item.id)}" aria-label="编辑 ${esc(item.title)} 的待确认问题">编辑</button></div>`).join('')}${!active.length&&!questions.length?`<div class="empty-inline">${view.filtered?'当日暂无待确认问题。':(p.requirements||[]).length?'暂无已整理出的待确认问题。':'业务需求与暂缓事项整理后，会集中显示在这里。'}</div>`:''}${resolved.length?`<details id="requirement-resolved" class="requirement-resolved"><summary>已解决事项 (${resolved.length})</summary>${resolved.map(item=>confirmationMarkup(p,item,true)).join('')}</details>`:''}</div></section>`;
  $('requirement-history')?.insertAdjacentHTML('afterend',versionSelect(p,view.date));
  if(dailyVersion(p,view.date)&&(view.date!==today()||oldDailyVersion(p,view.date)))for(const button of $('workspace').querySelectorAll('[data-action="edit-requirement"],[data-action="edit-requirement-confirmation"],[data-action="new-requirement"]')){button.disabled=true;button.title='历史版本保留原样，可在当天或全部日期中编辑。';}
}
async function saveRequirementFilter(value,mode=value?'date':'all'){
  const p=project();if(!p)return;const after=requirementAfterISO(value),previous=requirementDate(p);if(after===(p.requirementsAfter||'')&&mode===p.requirementsDateMode){await refresh();return;}
  const input=$('requirement-after');if(input)input.disabled=true;
  try{await request('requirement:filter',{id:p.id,after,mode});await refresh();}
  catch(error){if(project()?.id===p.id&&input?.isConnected)input.value=previous;throw error;}
  finally{if(input?.isConnected)input.disabled=false;}
}
async function organizeDaily(all=false,date=today(),recover=false){
  const p=project();if(!p||dailyBusy)return;
  if(!all&&!p.codex?.threadId){await bindCodex();return;}
  dailyBusy=true;resetOriginalConversation();render();
  try{
    const result=await request(all?'daily:all':'daily:run',{id:p.id,date,mode:recover?'append':organizeMode,catchUp:!all&&!recover,recover});
    const recovered=result.backfill?.results.filter(row=>row.savedVerified&&!row.archiveWarning)||[];
    if(!all&&!result.savedVerified&&!recovered.length)throw new Error(result.error||'整理结果尚未通过保存核验，请重试。');
    const errors=(result.results||[]).filter(row=>row.error).map(row=>`${row.name}：${row.error}`);
    const currentFailed=(result.results||[]).some(row=>row.id===p.id&&row.error);
    if(result.error)errors.push(`${date} 整理未完成：${result.error}`);
    for(const row of result.backfill?.results||[]){
      if(row.error||row.archiveWarning)errors.push(`${row.date} 补整理未完成：${row.error||row.archiveWarning}`);
      else if(row.pending)errors.push(`${row.date} 仍有 ${row.pending} 项待整理`);
    }
    if(result.backfill?.waiting.length)errors.push(`${result.backfill.waiting.join('、')} 还有未完成的对话`);
    if(result.backfill?.warning)errors.push(result.backfill.warning);
    if(result.archiveWarning)errors.push(result.archiveWarning);
    const latestRecovered=recovered.filter(row=>row.workCount||row.reportSaved).at(-1);
    const visibleDate=!result.workCount&&!result.reportSaved&&latestRecovered?latestRecovered.date:date;
    for(const day of [date,...recovered.map(row=>row.date)])dailyVersionSelections.delete(dailyVersionKey(p,day));
    if(!currentFailed&&project()?.id===p.id)recordDate=recordEndDate=reportDate=codexDate=visibleDate;
    await refresh();
    const message=all?`已检查 ${result.results.length} 个项目`:result.error?'':result.skipped?result.message:result.workCount?`已保存 ${date} 的 ${result.workCount} 项工作记录${result.reportSaved?'及日报':''}`:result.unfinishedCount?'当天对话还在进行，回复结束后可再次整理':'已保存整理结果，当天暂无可提炼的工作内容';
    const restored=recovered.length?`已补整理 ${recovered.map(row=>row.date).join('、')}`:'';
    const pending=result.pending?`还有 ${result.pending} 项待整理`:'';
    notify([restored,message,pending,...errors].filter(Boolean).join('；'),!!errors.length);
  }
  finally{dailyBusy=false;render();}
}
function historyDates(p){return p.historyDates??[...new Set([...(p.records||[]).map(item=>item.date),...(p.reports||[]).map(item=>item.date),...Object.keys(p.dailyHistory||{}),...(p.codex?.dailySummaries||[]).map(item=>item.date),...Object.entries(p.dailyDesk?.days||{}).filter(([,day])=>day.digest?.reportText).map(([date])=>date)])].filter(validDate).sort((a,b)=>b.localeCompare(a));}
function historySelect(id,dates,selected){return dates.length?`<select id="${id}" aria-label="选择历史日期"><option value="">历史日期</option>${dates.map(date=>`<option value="${esc(date)}" ${date===selected?'selected':''}>${esc(date)}</option>`).join('')}</select>`:'';}
function renderRecords(p){
  const original=p,date=recordSingleDate(),readonly=!!date&&oldDailyVersion(p,date),error=recordRangeError();if(date)p=dailyViewProject(p,date);
  const records=error?[]:sortedRecords(p).filter(r=>(!recordDate||r.date>=recordDate)&&(!recordEndDate||r.date<=recordEndDate)), groups=Map.groupBy?Map.groupBy(records,r=>r.date):records.reduce((m,r)=>(m.has(r.date)||m.set(r.date,[]),m.get(r.date).push(r),m),new Map());
  $('workspace').innerHTML=heading('WORK LOG','工作记录','',actionButton('export-records',recordExporting?'导出中…':'导出表格','upload',`id="export-records" ${error||!records.length||recordExporting?'disabled':''} aria-busy="${recordExporting}"`)+actionButton('new-record','记录工作','plus','','primary'))+
  `<div class="toolbar records-toolbar"><div class="filters"><label class="record-date-field" for="record-date">开始日期<input type="date" id="record-date" value="${esc(recordDate)}" aria-label="开始日期" ${error?'aria-invalid="true" aria-describedby="record-range-error"':''}></label><span class="record-date-separator" aria-hidden="true">至</span><label class="record-date-field" for="record-end-date">结束日期<input type="date" id="record-end-date" value="${esc(recordEndDate)}" aria-label="结束日期" ${error?'aria-invalid="true" aria-describedby="record-range-error"':''}></label>${historySelect('record-history',historyDates(original),date)}${recordDate||recordEndDate?'<button class="btn small" data-action="clear-record-date">全部日期</button>':''}</div></div>${error?`<p class="record-range-error" id="record-range-error" role="alert">${esc(error)}</p>`:''}`+
  (records.length?[...groups].map(([date,items])=>`<div class="records-day"><h2>${esc(date)}</h2><span>${items.length} 项工作记录</span></div>${items.map(r=>`<article class="record-card"><div class="record-head"><div><div class="item-key">${esc(r.issueKey||'未设置事项编号')}</div><h3>${esc(r.title)}</h3></div><div class="actions">${badge(r.status)}<button class="icon-btn" data-action="edit-record" data-item="${esc(r.id)}" aria-label="编辑 ${esc(r.title)}">${icon('edit',16)}</button></div></div><div class="record-columns"><div>${r.cause?`<div class="record-field"><div class="data-label">原因</div><div class="data-value">${esc(r.cause)}</div></div>`:''}<div class="record-field"><div class="data-label">处理</div><div class="data-value">${esc(r.action||'尚未填写')}</div></div></div><div class="record-field"><div class="data-label">结果</div><div class="data-value">${esc(r.result||'尚未明确')}</div></div></div>${r.attachments?.length?`<div class="attachment-line">附件：${esc(r.attachments.map(sourceText).join('\n'))}</div>`:''}<div class="record-footer"><div class="confirmation ${r.confirmed?'':'unconfirmed'}">${icon(r.confirmed?'check':'clock',13)}${automaticRecord(r)?'自动整理 · 可编辑':r.confirmed?'已核对 · 可用于日报':r.summaryOrigin?'已手动调整 · 待核对':'手工草稿 · 确认后可用于日报'}</div>${r.sourceRef?`<span class="small-text muted record-source">来源：${esc(sourceText(r.sourceRef))}</span>`:''}</div></article>`).join('')}`).join(''):empty('今天的有效工作，从这里留下',recordDate?'所选日期暂无记录。':'记下问题、原因、有效处理和结果。长对话留在 Codex，摘要留在这里。',actionButton('new-record','添加工作记录','plus','','primary'),'records'));
  if(date)$('record-history')?.insertAdjacentHTML('afterend',versionSelect(original,date));
  if(validDate(date)&&date<today()&&original.codex?.threadId)$('workspace').querySelector('.records-toolbar .filters').insertAdjacentHTML('beforeend',actionButton('recover-record-date',dailyBusy?'整理中…':'补整理这一天','refresh',dailyBusy?'disabled aria-busy="true"':'','small'));
  if(error)$('workspace').querySelector('.empty-state')?.remove();
  if(readonly)for(const button of $('workspace').querySelectorAll('[data-action="edit-record"],[data-action="new-record"]')){button.disabled=true;button.title='正在查看历史版本。';}
}
function reportKey(p,date=reportDate){return `${p.id}:${date}${oldDailyVersion(p,date)?':'+dailyVersion(p,date).id:''}`;}
function reportSignature(p,date){return JSON.stringify([p.dailyDesk?.days?.[date]?.organizedAt,p.dailyDesk?.days?.[date]?.digest?.reportText,(p.reports||[]).find(r=>r.date===date)?.updatedAt,summaryFor(p,date)?.fingerprint,summaryFor(p,date)?.updatedAt,(p.records||[]).filter(r=>r.date===date).map(r=>[r.id,r.updatedAt,r.confirmed,r.title,r.action,r.result]),(p.codex?.summaryDismissals||[]).filter(d=>d.date===date&&d.threadId===p.codex?.threadId)]);}
function reportText(p,date=reportDate){
  const key=reportKey(p,date),generated=reportGenerated.get(key),saved=(p.reports||[]).find(r=>r.date===date),validGenerated=generated?.signature===reportSignature(p,date);
  if(reportDrafts.has(key))return reportDrafts.get(key);
  const version=dailyVersion(p,date);if(version)return version.report?.text||version.digest?.reportText||'';
  if(validGenerated&&generated.explicit)return generated.text||'';
  if(saved&&!saved.autoArchived)return saved.text||'';
  if(validGenerated)return generated.text||'';
  const digest=p.dailyDesk?.days?.[date]?.digest,hasDismissals=(p.codex?.summaryDismissals||[]).some(d=>d.date===date&&d.threadId===p.codex?.threadId);
  return !hasDismissals&&digest?.workEvidenceVersion===2?digest.reportText||'':'';
}
function currentReportText(p,date=reportDate){const editor=$('report-text');return route==='reports'&&editor?.dataset.reportKey===reportKey(p,date)?editor.value:reportText(p,date);}
function reportPreviewMarkup(text){return text.trim()?renderMarkdown(text):'<div class="report-preview-empty">当天暂无日报内容。在项目概览点击整理当前项目后查看，也可切换到“编辑原文”填写。</div>';}
async function ensureReportContent(p,date){
  if(dailyVersion(p,date))return;
  const key=reportKey(p,date),signature=reportSignature(p,date);
  if(reportDrafts.has(key)||(p.reports||[]).some(r=>r.date===date&&!r.autoArchived)||reportGenerated.get(key)?.signature===signature||reportPending.has(key))return;
  reportPending.set(key,signature);
  try{
    const result=await request('report:generate',{id:p.id,date});
    reportGenerated.set(key,{...(typeof result==='string'?{text:result}:result),signature});
    if(route==='reports'&&project()?.id===p.id&&reportDate===date&&!reportDrafts.has(key)&&!(project().reports||[]).some(r=>r.date===date&&!r.autoArchived)&&reportSignature(project(),date)===signature){
      const text=reportGenerated.get(key).text||'',editor=$('report-text');if(editor)editor.value=text;
      const preview=$('report-preview');if(preview)preview.innerHTML=reportPreviewMarkup(text);
      const note=$('report-draft-note');if(note)note.textContent=result.needsReview?'自动草稿 · 待核对':'已整理 · 可编辑';
    }
  }catch(error){reportGenerated.set(key,{text:'',signature,error:error.message});if(route==='reports'&&project()?.id===p.id&&reportDate===date)notify(error.message,true);}
  finally{reportPending.delete(key);const current=project();if(route==='reports'&&current?.id===p.id&&reportDate===date&&reportSignature(current,date)!==signature)void ensureReportContent(current,date);}
}
function renderReports(p){
  const original=p,readonly=oldDailyVersion(p,reportDate);
  const savedDates=p.savedReportDates??(p.reports||[]).map(r=>r.date).sort().reverse().slice(0,12);
  p=dailyViewProject(p,reportDate);
  const records=(p.records||[]).filter(r=>r.date===reportDate), confirmed=records.filter(r=>r.confirmed), auto=records.filter(automaticRecord), text=reportText(p),saved=(p.reports||[]).find(r=>r.date===reportDate),key=reportKey(p),editing=reportModes.get(key)==='edit',dirty=reportDrafts.has(key)&&(!saved||reportDrafts.get(key)!==saved.text);
  $('workspace').innerHTML=heading('DAILY REPORT','日报','')+
  `<div class="report-grid"><section class="panel report-document"><div class="report-toolbar"><label class="small-text">工作日期 <input type="date" id="report-date" value="${esc(reportDate)}" aria-label="日报日期"></label>${historySelect('report-history',historyDates(p),reportDate)}<div class="report-toolbar-actions"><div class="report-view-switch" role="group" aria-label="日报显示方式">${actionButton('preview-report','预览',null,`id="report-preview-mode" type="button" aria-pressed="${!editing}"`,'small'+(!editing?' selected':''))}${actionButton('edit-report','编辑原文','edit',`id="report-edit-mode" type="button" aria-pressed="${editing}"`,'small'+(editing?' selected':''))}</div></div></div><div id="report-draft-note" class="report-draft-note ${dirty?'edited':''}">${dirty?'编辑中的草稿':saved?'已保存 · 可继续编辑':'自动草稿 · 待核对'}</div><div id="report-preview" class="markdown-body report-preview" role="article" aria-label="日报预览" ${editing?'hidden':''}>${reportPreviewMarkup(text)}</div><textarea id="report-text" class="report-editor" data-report-key="${esc(key)}" aria-label="日报 Markdown 原文" spellcheck="false" ${editing?'':'hidden'} placeholder="用 Markdown 编辑日报内容…">${esc(text)}</textarea><div class="report-footer">${actionButton('save-report','保存',null)}${actionButton('copy-report','复制','copy')}${actionButton('export-report','导出 Markdown','upload','','primary')}</div></section><aside class="panel report-aside"><div class="eyebrow">${esc(reportDate)}</div><h3>当天工作</h3><div class="report-stat"><span>自动整理</span><strong>${auto.length}</strong></div><div class="report-stat"><span>已核对记录</span><strong>${confirmed.length}</strong></div><button class="link-btn report-record-link" data-action="show-day-records">查看当天工作 ${icon('arrow',14)}</button><div class="saved-reports"><h3>已保存日报</h3>${savedDates.length?savedDates.map(date=>`<button class="saved-report" data-action="open-report" data-date="${esc(date)}">${esc(date)} ${icon('arrow',13)}</button>`).join(''):'<p>尚无已保存日报。</p>'}</div></aside></div>`;
  $('report-history')?.insertAdjacentHTML('afterend',versionSelect(original,reportDate));
  if(readonly){$('report-draft-note').textContent='历史版本 · 只读';for(const button of $('workspace').querySelectorAll('[data-action="save-report"],[data-action="edit-report"]'))button.disabled=true;$('report-text').readOnly=true;}
  void ensureReportContent(p,reportDate);
}
function renderCodex(p){
  const bound=p.codex?.threadId,summary=summaryFor(p,codexDate),items=(summary?.items||[]).map((item,index)=>({item,index})).filter(({item})=>!summaryDismissed(p,codexDate,item)),status={state:p.dailyDesk?.days?.[codexDate]?.status||'idle',message:p.dailyDesk?.days?.[codexDate]?.message||''},running=dailyBusy||status.state==='running',modelReady=state.modelSettings?.enabled&&(state.modelSettings?.keyConfigured||state.modelSettings?.keyRequired===false);
  const dates=p.codexDates??[...new Set([today(),...Object.keys(p.dailyDesk?.days||{}),...codexWorkDates(p)])].sort((a,b)=>b.localeCompare(a));
  const statusText=dailyStatusText(p,codexDate);
  $('workspace').innerHTML=heading('DAILY CAPTURE','Codex 收录','',actionButton('paste-record','粘贴有效内容','copy')+actionButton('summary-rules','整理规则','records'))+
  `<section class="panel codex-binding"><div><div class="binding-title">${icon('codex',21)}${bound?'已关联 · 手动整理':'关联你正在使用的会话'}</div><div class="binding-path">${bound?'整理同一开发目录的当日对话，包含已归档会话。':''}开发目录：${esc(p.devDir)}</div></div>${actionButton('bind-codex',bound?'更换会话':'选择会话','link','','small')}</section>
  ${state.releaseLog?releaseLogMarkup(state.releaseLog,p.id):''}
  <section class="codex-daily"><div class="daily-toolbar"><div class="daily-date-controls"><label for="codex-date">工作日期<input type="date" id="codex-date" value="${esc(codexDate)}" aria-label="Codex 工作日期"></label>${dates.length>1?`<select id="codex-history" aria-label="选择历史工作日期"><option value="">历史日期</option>${dates.map(date=>`<option value="${esc(date)}" ${date===codexDate?'selected':''}>${esc(date)}</option>`).join('')}</select>`:''}</div><div class="daily-toolbar-actions"><span class="daily-count">${codexDate===today()?'今日':'当日'} <strong>${items.length}</strong> 项</span></div></div>
  
  <div class="daily-status"><span class="summary-state ${running?'running':status.state==='error'?'error':''}">${icon(running?'refresh':'clock',14)}${esc(statusText)}</span><span class="summary-method">${summary?summary.method==='model'?'模型整理':'本地整理':modelReady?'点击后模型整理':'本地收录'}${summary?.updatedAt?` · ${esc(new Date(summary.updatedAt).toLocaleTimeString('zh-CN',{timeZone:'Asia/Shanghai',hour:'2-digit',minute:'2-digit'}))} 更新`:''}</span></div>
  ${!modelReady?'<p class="local-summary-note">请在模型设置中配置服务，整理按钮仅在点击时调用模型。</p>':''}
  <div id="daily-summaries" class="summary-cards">${items.length?items.map(({item,index})=>summaryItemMarkup(p,item,index)).join(''):empty(!bound?'先关联项目会话':'当日暂无整理结果',!bound?'确认会话入口后，在项目概览点击整理当前项目。':'在项目概览点击整理当前项目后，这里展示已保存的当日成果。',bound?'':actionButton('bind-codex','选择会话','link','','primary'),'records')}</div></section>
  ${bound?`<details id="codex-original" class="panel original-conversation" ${originalOpen?'open':''}><summary><span>${icon('codex',18)}查看已收录对话</span><small>需要追溯时再展开</small></summary><div id="codex-turns" class="original-content">${originalLoading?'<div class="loading-state">正在打开已收录对话…</div>':codexResult?codexTurnsMarkup(codexResult):'<div class="empty-inline">仅展示上次点击整理时保存的对话。</div>'}</div></details>`:''}`;
  bindReleaseLog($('workspace'),p.id);
  $('codex-original')?.addEventListener('toggle',event=>{const details=event.currentTarget;if(!details.isConnected)return;originalOpen=details.open;if(originalOpen&&!codexResult&&!originalLoading)void loadOriginalConversation();});
}
function summaryItemMarkup(p,item,index){
  if(summaryDismissed(p,codexDate,item))return '';
  const record=summaryRecordFor(p,codexDate,item),value=record||item;
  return `<article class="summary-card"><div class="summary-card-head"><div><div class="item-key">${esc(value.issueKey||'当日工作')}</div><h3>${esc(value.title)}</h3></div>${badge(value.status||'进行中')}</div>${value.result?`<div class="markdown-body summary-result">${renderMarkdown(value.result)}</div>`:''}<div class="summary-description">${value.cause?`<div><span>原因</span><div class="markdown-body summary-field">${renderMarkdown(value.cause)}</div></div>`:''}${value.action?`<div><span>处理</span><div class="markdown-body summary-field">${renderMarkdown(value.action)}</div></div>`:''}</div><div class="summary-card-footer"><button class="link-btn" data-action="edit-summary-record" data-summary="${index}">编辑记录 ${icon('edit',13)}</button></div>${value.sourceRef||value.attachments?.length?`<details class="summary-sources"><summary>来源与附件</summary><div class="source-line">${esc(sourceText(value.sourceRef))}${value.attachments?.length?`\n${esc(value.attachments.map(sourceText).join('\n'))}`:''}</div></details>`:''}</article>`;
}
function codexTurnsMarkup(result){
  const turns=(result.turns||[]).filter(t=>(t.date||dateKey(t.timestamp))===codexDate);
  return `<div class="original-toolbar"><span>${esc(codexDate)} · ${turns.length} 轮对话</span></div>${result.truncated?`<div class="notice warning">${esc(result.warning||'本日原对话较大，仅载入部分内容，请核对遗漏。')}</div>`:''}${codexUpdated?'<div class="notice">原对话有新内容，可按需刷新。</div>':''}${turns.length?turns.map(t=>{const index=result.turns.indexOf(t);return `<article class="turn-card"><div class="turn-card-head"><span>${esc(t.timestamp?new Date(t.timestamp).toLocaleTimeString('zh-CN',{timeZone:'Asia/Shanghai',hour:'2-digit',minute:'2-digit'}):t.date)}</span><span>原对话</span></div><h3 class="turn-question">${esc(brief(t.userText||'项目工作',100))}</h3><p class="turn-excerpt">${esc(brief(t.assistantText,170)||'尚无最终答复')}</p><details class="turn-detail"><summary>展开这一轮完整内容</summary>${t.userText?`<div class="turn-user"><span class="turn-label">问题 / 补充内容</span><div class="markdown-body">${renderMarkdown(t.userText)}</div></div>`:''}<div class="turn-assistant"><span class="turn-label">CODEX 最终答复</span><div class="markdown-body">${renderMarkdown(t.assistantText||'尚无最终答复')}</div></div><details class="turn-source"><summary>查看 Markdown 原文</summary>${t.userText?`<div class="turn-label">问题 / 补充内容</div><pre>${esc(t.userText)}</pre>`:''}<div class="turn-label">CODEX 最终答复</div><pre>${esc(t.assistantText||'尚无最终答复')}</pre></details>${t.attachments?.length?`<div class="attachment-line">媒体与文件：${esc(t.attachments.map(sourceText).join('\n'))}</div>`:''}<div class="turn-actions">${actionButton('capture-record','手工收录为记录','records',`data-turn="${index}"`,'small')}${actionButton('capture-requirement','手工收录为需求','requirements',`data-turn="${index}"`,'small')}</div></details></article>`;}).join(''):empty('当日尚无已收录对话','在项目概览点击整理当前项目后查看。','','codex')}`;
}
async function loadOriginalConversation(){
  const p=project(),date=codexDate;if(!p?.codex?.threadId||originalLoading)return;const token=++originalRequestToken,threadId=p.codex.threadId,current=()=>token===originalRequestToken&&project()?.id===p.id&&project()?.codex?.threadId===threadId&&codexDate===date;
  originalLoading=true;if($('codex-turns'))$('codex-turns').innerHTML='<div class="loading-state">正在打开已收录对话…</div>';
  try{const result=await request('codex:read',{id:p.id,date});if(!current())return;codexResult=result;codexUpdated=false;if(route==='codex'&&$('codex-turns'))$('codex-turns').innerHTML=codexTurnsMarkup(result);}
  catch(error){if(current()&&route==='codex'&&$('codex-turns'))$('codex-turns').innerHTML=`<div class="notice warning">${esc(error.message)}</div>`;}
  finally{if(current())originalLoading=false;}
}

function field(name,label,value='',options={}){
  const {type='text',required=false,placeholder='',help='',rows=3}=options, req=required?' required':'', common=`name="${name}" id="field-${name}"${req}`;
  let control=type==='textarea'?`<textarea ${common} rows="${rows}" placeholder="${esc(placeholder)}">${esc(value)}</textarea>`:type==='select'?`<select ${common}>${options.values.map(v=>{const option=typeof v==='object'?v:{value:v,label:v};return `<option value="${esc(option.value)}" ${value===option.value?'selected':''}>${esc(option.label)}</option>`;}).join('')}</select>`:`<input ${common} type="${type}" value="${esc(value)}" placeholder="${esc(placeholder)}">`;
  if(options.directory)control=`<div class="field-with-btn">${control}<button type="button" class="btn" data-action="choose-directory" data-field="${name}">选择目录</button></div>`;
  return `<label class="field" for="field-${name}"><span>${esc(label)}${required?'<span class="label-required">*</span>':''}</span>${control}${help?`<small>${esc(help)}</small>`:''}</label>`;
}
function showForm(title,description,body,submit,options={}){
  modalReturnFocus=document.activeElement;
  modalSubmit=submit;modalTest=null;
  $('dialog-content').innerHTML=`<form id="modal-form"><div class="dialog-head"><div><h2>${esc(title)}</h2><p>${esc(description)}</p></div><button class="icon-btn" type="button" data-action="close-dialog" aria-label="关闭">${icon('close',17)}</button></div><div class="dialog-body"><div id="form-error" class="form-error" role="alert" tabindex="-1"></div>${body}</div><div class="dialog-footer">${options.remove?actionButton(options.remove,'删除',null,'type="button"','danger small'):''}${options.secondary||''}<button type="button" class="btn" data-action="close-dialog">取消</button><button type="submit" class="btn primary">${esc(options.submitLabel||'保存')}</button></div></form>`;
  if(!$('form-dialog').open)$('form-dialog').showModal();
  setTimeout(()=>$('modal-form')?.querySelector('input:not([type=checkbox]),textarea,select')?.focus(),0);
}
function closeForm(){const key=$('field-apiKey');if(key)key.value='';$('form-dialog').close();modalSubmit=null;modalTest=null;if(route==='codex'&&project())render();modalReturnFocus?.focus?.();}
function projectManagerMarkup(){
  const group=(title,projects,archived)=>`<section class="project-manager-group"><h3>${title} · ${projects.length}</h3>${projects.length?projects.map(p=>`<div class="project-manager-row"><div><strong>${esc(p.name)}</strong><small>${esc(archived?`归档于 ${dayLabel(p.archivedAt.slice(0,10))}`:p.stage||'')}</small></div>${actionButton(archived?'restore-project':'archive-project',archived?'恢复关注':'归档',null,`type="button" data-project-id="${esc(p.id)}" aria-label="${archived?'恢复关注':'归档'} ${esc(p.name)}"`,'small')}</div>`).join(''):`<p class="muted">${archived?'暂无归档项目':'暂无关注项目'}</p>`}</section>`;
  return group('关注中',state.projects,false)+group('已归档',state.archivedProjects||[],true);
}
function projectManager(){
  showForm('管理项目','归档后移出项目列表和全部项目整理范围，历史资料保留，可随时恢复。',`<div id="project-manager-content">${projectManagerMarkup()}</div>`,async()=>{},{submitLabel:'完成'});
}
async function materialTagForm(targetId){
  const p=project(),item=[...(p.files||[]),...(p.folders||[])].find(item=>item.targetId===targetId);if(!item)throw new Error('资料已变更，请刷新');
  const evidence=(item.tags||[]).filter(t=>!t.inherited&&t.evidence);
  showForm('资料标签',item.name||item.kind,field('tags','标签',(item.ownTags||[]).join('，'),{help:'用逗号分隔，最多 8 个；人工标签优先，自动整理不会覆盖。目录标签会供下属文件检索使用。'})+(evidence.length?`<details><summary>自动标签依据</summary>${evidence.map(t=>`<p>${esc(t.evidence)}</p><p class="small-text muted">${esc(t.sourceAt||'')} · ${esc(t.sourceRef||'')}</p>`).join('')}</details>`:''),async values=>{
    const labels=String(values.tags||'').split(/[,，\n]/).map(t=>t.trim()).filter(Boolean);await request('material:tags-save',{id:p.id,targetId,labels});await refresh();notify('标签已保存，自动整理不会覆盖');
  });
}
async function materialSettingsForm(){
  const settings=await request('material:settings');
  showForm('资料展示设置','对所有项目生效，工作台与悬浮框共用。',`<p class="muted">只隐藏列表、检索和数量，不删除文件，不改动项目需求或模型整理范围。</p>${field('ignoreRules','忽略规则',settings.ignoreRules,{type:'textarea',help:'每行一条 .gitignore 规则。例如 *.java、*.js、*.ts；草稿/ 隐藏目录；!说明.js 保留例外。路径相对各自资料根目录，导入文件中的原有路径规则也按此解释。'})}<div class="actions"><button type="button" class="btn small" id="import-ignore-rules">导入 .gitignore / 文本</button><button type="button" class="btn small" id="reset-ignore-rules">恢复预设</button><button type="button" class="btn small" id="clear-ignore-rules">显示全部格式</button></div><p id="ignore-import-status" class="small-text muted" role="status"></p>`,async form=>{
    await request('material:settings-save',{ignoreRules:form.ignoreRules});await refresh();notify('资料展示设置已保存，两个窗口已同步');
  });
  $('import-ignore-rules').addEventListener('click',async()=>{try{const imported=await request('material:ignore-import');if(imported){$('field-ignoreRules').value=imported.ignoreRules;$('ignore-import-status').textContent=`已载入 ${imported.name}，点击保存后生效。`;}}catch(error){$('ignore-import-status').textContent=error.message;}});
  $('reset-ignore-rules').addEventListener('click',()=>{$('field-ignoreRules').value=settings.defaults;});
  $('clear-ignore-rules').addEventListener('click',()=>{$('field-ignoreRules').value='';});
}
async function modelSettingsForm(){
  const config=await request('model:settings');let pendingKey='',pendingScope='',listGeneration=0,keyGeneration=0,busy=false,availableModels=[];
  const providerNames={deepseek:'DeepSeek',compatible:'OpenAI 兼容接口',anthropic:'Anthropic 原生接口'};
  const presets=[
    {value:'custom',label:'自定义服务'},
    {value:'deepseek',label:'DeepSeek',provider:'deepseek',baseUrl:'https://api.deepseek.com'},
    {value:'moonshot',label:'Moonshot / Kimi',provider:'compatible',baseUrl:'https://api.moonshot.cn/v1'},
    {value:'zhipu',label:'智谱',provider:'compatible',baseUrl:'https://open.bigmodel.cn/api/paas/v4'},
    {value:'siliconflow',label:'硅基流动',provider:'compatible',baseUrl:'https://api.siliconflow.cn/v1'},
    {value:'openrouter',label:'OpenRouter',provider:'compatible',baseUrl:'https://openrouter.ai/api/v1'},
    {value:'gemini',label:'Gemini（兼容接口）',provider:'compatible',baseUrl:'https://generativelanguage.googleapis.com/v1beta/openai'},
    {value:'anthropic',label:'Anthropic / Claude',provider:'anthropic',baseUrl:'https://api.anthropic.com/v1'},
    {value:'ollama',label:'Ollama（本地）',provider:'compatible',baseUrl:'http://localhost:11434/v1'}
  ];
  const endpoint=value=>{try{return new URL(String(value||'').trim()).href.replace(/\/+$/,'');}catch{return '';}};
  const scope=values=>`${values.provider||'deepseek'}|${endpoint(values.baseUrl)}`;
  const initialPreset=presets.find(item=>item.baseUrl&&scope(item)===scope(config))?.value||'custom';
  const payloadFrom=form=>{
    const values=Object.fromEntries(new FormData(form)),currentScope=scope(values),apiKey=String(values.apiKey||(currentScope===pendingScope?pendingKey:'')||'').trim(),clearKey=!!form.elements.clearKey?.checked;
    if(clearKey&&apiKey)throw new Error('清除密钥时，请先清空新密钥输入。');
    return {config:{enabled:!!form.elements.enabled.checked,provider:values.provider||'deepseek',baseUrl:String(values.baseUrl||'').trim(),model:String(values.model||'').trim()},...(apiKey?{apiKey}:{}),...(clearKey?{clearKey:true}:{})};
  };
  const body=`<div class="model-provider"><span>${icon('codex',22)}</span><div><strong id="model-provider-name">${esc(providerNames[config.provider]||providerNames.deepseek)}</strong><small>将长对话整理成简短工作成果</small></div></div><label class="checkbox-field model-enabled"><input type="checkbox" name="enabled" ${config.enabled!==false?'checked':''}><span>启用模型整理（仅点击按钮时调用）</span></label><div class="field-row model-preset-row">${field('servicePreset','服务预设',initialPreset,{type:'select',values:presets})}${field('provider','接口类型',config.provider||'deepseek',{type:'select',values:Object.entries(providerNames).map(([value,label])=>({value,label}))})}</div>`+field('baseUrl','API 地址',config.baseUrl||'https://api.deepseek.com',{required:true,type:'url',help:'填写服务商提供的接口根地址。OpenAI 兼容服务通常包含 /v1。'})+field('apiKey','API Key','',{type:'password',placeholder:config.keyConfigured?'已保存密钥，留空保留':'输入 API Key',help:'密钥不会回显；支持无需密钥的本地模型服务。'})+(config.keyConfigured?'<label class="checkbox-field model-clear-key"><input type="checkbox" name="clearKey"><span>清除已保存的密钥</span></label>':'')+`<div class="field model-name-field"><label for="field-model">模型名称<span class="label-required">*</span></label><div class="field-with-btn"><input name="model" id="field-model" required value="${esc(config.model||'')}" placeholder="获取列表后选择，也可直接输入" autocomplete="off" spellcheck="false"><button type="button" class="btn" id="fetch-models">获取模型列表</button></div><small>先填写地址和密钥，再获取可用模型；不支持列表时，可直接填写模型名称。</small></div><div id="model-list-status" class="model-list-status" role="status" aria-live="polite"></div><div id="model-list-container" class="model-list-container" hidden><label class="field" for="model-list-filter"><span>筛选模型</span><input id="model-list-filter" type="search" placeholder="输入名称或模型 ID" autocomplete="off"></label><label class="field" for="field-availableModel"><span>可用模型 <small id="model-list-count"></small></span><select id="field-availableModel" size="5" aria-label="选择可用模型"></select></label><small>选择后将模型 ID 填入筛选框和模型名称；清空筛选可查看全部，保存设置后生效。</small></div><div id="model-key-status" class="model-key-status" role="status" aria-live="polite">${esc(config.keyError||(config.keyConfigured?('当前接口的密钥已保存'+(config.savedAt?' · '+requirementTime(config.savedAt):'')):config.keyStatus==='other-service'?'当前接口尚未配置密钥，其他接口的密钥仍已保留':''))}</div><p class="model-disclosure">只有点击整理按钮时，才发送所选日期未整理的对话片段、新增资料摘录和必要的已整理背景；刷新与跨日归档不读取对话、不调用模型。</p>`;
  showForm('模型设置','点击整理时读取当日对话并调用模型，平时只展示已保存内容。',body,async()=>{
    const form=$('modal-form'),payload=payloadFrom(form);
    rememberKey(payload);
    try{const saved=await request('model:save',payload);state.modelSettings=saved;pendingKey='';pendingScope='';await refresh(false);notify('模型设置已保存并核验');}
    finally{const key=form.querySelector('[name=apiKey]');if(key)key.value='';}
  },{submitLabel:'保存设置',secondary:actionButton('test-model','测试连接',null,'type="button"','small')});
  const form=$('modal-form'),dialog=$('form-dialog'),keyInput=form.elements.apiKey,baseInput=form.elements.baseUrl,providerInput=form.elements.provider,presetInput=form.elements.servicePreset,modelInput=form.elements.model,fetchButton=form.querySelector('#fetch-models'),listStatus=form.querySelector('#model-list-status'),listContainer=form.querySelector('#model-list-container'),listFilter=form.querySelector('#model-list-filter'),listSelect=form.querySelector('#field-availableModel'),status=form.querySelector('#model-key-status'),error=form.querySelector('#form-error'),submit=form.querySelector('[type=submit]');
  const isOpen=()=>form.isConnected&&dialog.open&&$('modal-form')===form;
  keyInput.autocomplete='off';keyInput.spellcheck=false;
  const currentScope=()=>scope({provider:providerInput.value,baseUrl:baseInput.value});
  const resetList=()=>{listGeneration++;availableModels=[];listSelect.replaceChildren();listFilter.value='';listContainer.hidden=true;listStatus.textContent='';listStatus.classList.remove('warning-text');};
  const resetPendingKey=()=>{pendingKey='';pendingScope='';keyGeneration++;keyInput.value='';keyInput.placeholder=config.keyConfigured&&currentScope()===scope(config)?'已保存密钥，留空保留':'输入此地址的 API Key';status.textContent='';resetList();};
  baseInput.addEventListener('input',()=>{presetInput.value='custom';resetPendingKey();});
  baseInput.addEventListener('change',resetPendingKey);
  providerInput.addEventListener('change',event=>{presetInput.value='custom';form.querySelector('#model-provider-name').textContent=providerNames[event.target.value]||providerNames.compatible;resetPendingKey();});
  presetInput.addEventListener('change',()=>{
    const preset=presets.find(item=>item.value===presetInput.value);
    if(preset?.baseUrl){providerInput.value=preset.provider;baseInput.value=preset.baseUrl;modelInput.value='';form.querySelector('#model-provider-name').textContent=providerNames[preset.provider];}
    if(form.elements.clearKey)form.elements.clearKey.checked=false;
    resetPendingKey();
    if(preset?.value==='ollama')keyInput.placeholder='本地服务可留空';
    if(preset?.value==='zhipu')listStatus.textContent='若服务未提供模型列表，可直接填写控制台中的模型名称。';
  });
  keyInput.addEventListener('input',()=>{keyGeneration++;pendingKey='';pendingScope='';status.textContent='';resetList();});
  modelInput.addEventListener('input',()=>{status.textContent='';listSelect.value=modelInput.value;});
  form.elements.clearKey?.addEventListener('change',event=>{resetPendingKey();if(event.target.checked)keyInput.placeholder='保存后清除密钥';});
  const renderModels=()=>{
    const query=listFilter.value.trim().toLocaleLowerCase(),items=availableModels.filter(item=>`${item.id} ${item.name||''}`.toLocaleLowerCase().includes(query));
    listSelect.innerHTML=items.map(item=>`<option value="${esc(item.id)}">${esc(item.name&&item.name!==item.id?`${item.name} · ${item.id}`:item.id)}</option>`).join('');listSelect.value=modelInput.value;
    form.querySelector('#model-list-count').textContent=`${items.length} / ${availableModels.length}`;
    listSelect.disabled=!items.length;
  };
  listFilter.addEventListener('input',renderModels);
  const chooseModel=()=>{if(listSelect.value&&!listSelect.disabled){modelInput.value=listSelect.value;listFilter.value=listSelect.value;modelInput.setCustomValidity('');status.textContent='';}};
  listSelect.addEventListener('change',chooseModel);
  listSelect.addEventListener('click',event=>{const option=event.target.closest('option');if(option?.parentElement===listSelect&&!option.disabled&&option.selected)chooseModel();});
  listSelect.addEventListener('keydown',event=>{if(event.key==='Enter'||event.key===' '){event.preventDefault();chooseModel();}});
  const rememberKey=payload=>{if(payload.apiKey){pendingKey=payload.apiKey;pendingScope=scope(payload.config);keyInput.value='';keyInput.placeholder='密钥已暂存，点击保存设置完成配置';}};
  const lock=locked=>{busy=locked;submit.disabled=locked;fetchButton.disabled=locked;};
  fetchButton.addEventListener('click',async()=>{
    if(busy||!baseInput.reportValidity())return;
    let payload;try{payload=payloadFrom(form);if(payload.clearKey)throw new Error('取消“清除已保存的密钥”后，可获取模型列表。');}catch(failure){listStatus.textContent=failure.message||String(failure);listStatus.classList.add('warning-text');return;}
    const generation=++listGeneration,requestedScope=scope(payload.config),requestedKeyGeneration=keyGeneration;rememberKey(payload);lock(true);error.classList.remove('show');listStatus.classList.remove('warning-text');listStatus.textContent='正在获取可用模型…';
    try{
      const result=await request('model:list',{config:payload.config,...(payload.apiKey?{apiKey:payload.apiKey}:{})});
      if(!isOpen()||generation!==listGeneration||requestedScope!==currentScope()||requestedKeyGeneration!==keyGeneration)return;
      const unique=new Map();for(const item of result.models||[]){if(typeof item?.id==='string'&&item.id.trim())unique.set(item.id,{id:item.id,name:typeof item.name==='string'?item.name:''});if(unique.size>=1000)break;}
      availableModels=[...unique.values()];listContainer.hidden=!availableModels.length;renderModels();listStatus.textContent=availableModels.length?(result.truncated?`已获取前 ${availableModels.length} 个模型，可筛选选择或手动填写未列出的模型。`:`已获取 ${availableModels.length} 个模型，请选择用于整理对话的模型。`):'接口未返回可用模型，可直接填写模型名称。';
    }catch(failure){if(isOpen()&&generation===listGeneration&&requestedScope===currentScope()){listStatus.textContent=`${failure.message||String(failure)} 仍可直接填写模型名称。`;listStatus.classList.add('warning-text');}}
    finally{if(isOpen())lock(false);}
  });
  modalTest=async()=>{
    if(busy||!form.reportValidity())return;let payload;try{payload=payloadFrom(form);if(payload.clearKey)throw new Error('清除密钥后将使用本地整理，无需测试模型连接。');}catch(failure){error.textContent=failure.message||String(failure);error.classList.add('show');error.focus();return;}
    const requestedScope=scope(payload.config),requestedModel=payload.config.model,requestedKeyGeneration=keyGeneration;rememberKey(payload);lock(true);error.classList.remove('show');status.textContent='正在测试连接…';
    try{const result=await request('model:test',{config:payload.config,...(payload.apiKey?{apiKey:payload.apiKey}:{})});if(isOpen()){const unchanged=requestedScope===currentScope()&&requestedModel===modelInput.value.trim()&&requestedKeyGeneration===keyGeneration;status.textContent=unchanged?result.message||'连接正常，保存设置后生效。':'设置已更改，请重新测试连接。';if(unchanged&&pendingKey)keyInput.placeholder='密钥已验证，点击保存设置完成配置';}}
    catch(failure){if(isOpen()&&requestedScope===currentScope()&&requestedKeyGeneration===keyGeneration){status.textContent='';error.textContent=failure.message||String(failure);error.classList.add('show');error.focus();}}
    finally{if(isOpen())lock(false);}
  };
  dialog.addEventListener('close',()=>{pendingKey='';pendingScope='';listGeneration++;keyGeneration++;},{once:true});
}
async function summaryRulesForm(){
  const rules=await request('summary:rules'),p=project();
  const body=field('text','整理要求',rules.text??rules.defaultText??'',{type:'textarea',rows:12,help:'所有项目共用。保存后，新规则用于后续新增成果。保存不触发整理，下次点击整理时使用；人工记录和已保存日报保留。'})+(rules.path?`<p class="model-disclosure source-line">规则文件：<span class="mono">${esc(rules.path)}</span></p>`:'');
  showForm('整理规则','用简短、统一的表达整理每天的有效工作。',body,async values=>{await request('summary:rules-save',{text:values.text});await refresh(false);notify('整理规则已保存，用于后续新增成果');},{submitLabel:'保存规则'});
  $('field-text').maxLength=16000;
}
async function summaryPresetForm(){
  const preset=await request('summary:preset');
  const body=field('reportExample','日报样例（选填）',preset.reportExample,{type:'textarea',rows:6,placeholder:'粘贴一段你满意的日报，例如：\n客户账单\n卡航测试问题已修改并交付。海运还未回复测试结果，需要再联系对接人。',help:'只参考表达风格，样例内容不会当作项目事实。'})+field('instructions','整理要求（选填）',preset.instructions,{type:'textarea',rows:4,placeholder:'例如：用简短自然语言，少术语；相关修改合成一项，重点写已完成的功能和需要客户配合的问题。',help:'用于项目概览、需求、工作记录和日报；所有项目共用。'})+`<div class="actions"><button type="button" class="btn small" id="reset-summary-preset">恢复当前基础风格</button></div><p id="preset-draft-status" class="small-text muted" role="status">留空沿用当前基础规则。保存不调用模型，下次点击整理时生效。</p><details class="preset-base-rules"><summary>查看当前基础规则</summary><div class="markdown-body">${renderMarkdown(preset.baseText||'')}</div></details>`;
  showForm('模型整理预设','贴入你的日报样例，设定整理风格。',body,async values=>{await request('summary:preset-save',values);await refresh(false);notify('整理预设已保存，下次点击整理时生效');},{submitLabel:'保存预设'});
  $('field-reportExample').maxLength=preset.limits.reportExample;$('field-instructions').maxLength=preset.limits.instructions;
  $('reset-summary-preset').addEventListener('click',()=>{$('field-reportExample').value='';$('field-instructions').value='';$('preset-draft-status').textContent='已清空预设草稿，保存后沿用当前基础规则。';});
}
async function localDataForm(){
  const info=await request('data:info');
  showForm('本地数据','运行数据与项目源码分开保存。',`<p>项目记录、资料副本、备忘录、整理预设和加密密钥统一保存在：</p><p class="directory-path">${esc(info.path)}</p><div class="actions">${actionButton('data-open','打开数据目录','files','type="button"','small')}${actionButton('data-copy','复制路径','copy','type="button"','small')}</div><p class="small-text muted">客户原始资料仍在关联目录。迁移备份保存在数据目录旁的 backups 文件夹。</p>`,async()=>{},{submitLabel:'完成'});
}
function projectForm(edit=false){
  const p=edit?project():{};
  showForm(edit?'编辑项目':'关联新项目',edit?'调整项目状态与关联目录。':'两个目录保持原位，管理记录由 FDE Desk 单独保存。',field('name','项目名称',p.name,{required:true,placeholder:'例如：客户业务助手'})+field('customer','客户 / 团队',p.customer,{placeholder:'选填'})+field('sourceDir','原始资料目录',p.sourceDir,{required:true,directory:true,help:'只读建立索引，不移动或修改原始文件。'})+field('devDir','项目开发目录',p.devDir,{required:true,directory:true,help:'与你在 Codex 中开发时使用的目录一致。'})+`<label class="checkbox-field"><input type="checkbox" name="indexArtifacts" ${edit&&p.indexArtifacts!==false?'checked':''}><span>同时收录开发目录中的成果文件</span></label><p class="small-text muted">关闭后只收录原始及手动补充资料，开发目录仍用于关联 Codex 会话。</p>`+field('artifactDir','开发成果关注目录',p.artifactDir||p.devDir,{directory:true,help:'仅索引此范围，Codex 会话仍按项目开发目录关联；留空使用开发目录。'})+(edit?field('stage','当前阶段',p.stage||'需求梳理',{type:'select',values:['需求梳理','开发中','自测中','客户测试','反馈修复','已交付','维护中','已完成']})+field('nextAction','下一步行动',p.nextAction,{type:'textarea',placeholder:'下一件需要推进的事情'})+field('blocker','阻塞 / 等待配合',p.blocker,{type:'textarea',placeholder:'没有则留空'}):''),async values=>{values.indexArtifacts=!!$('modal-form').elements.indexArtifacts.checked;values.artifactDir=values.artifactDir.trim()||values.devDir;if(edit)await request('project:update',{id:p.id,patch:values});else await request('project:create',values);codexResult=null;await refresh();notify(edit?'项目已更新':'项目已建立，请确认 Codex 会话入口');if(!edit)setTimeout(()=>bindCodex().catch(error=>notify(error.message,true)),0);});
}
function requirementForm(input={}){
  const p=project();
  showForm(input.id?'编辑需求':'补充需求','保留简明需求与来源；人工修改会保留。',field('title','需求名称',input.title,{required:true})+field('description','需求说明',input.description,{type:'textarea',rows:5,placeholder:'用户需要实现什么，已明确的范围是什么'})+field('status','确认状态',input.status||'待确认',{type:'select',values:['待确认','已明确','已变更','已完成']})+field('questionsText','待确认问题',(Array.isArray(input.questions)?input.questions:[]).join('\n'),{type:'textarea',rows:3,placeholder:'每行一个问题',help:'已确认的问题可删除；清空后不再列入待确认问题。'})+field('sourceRef','来源 / 证据',sourceText(input.sourceRef),{type:'textarea',placeholder:'资料路径、页码、消息日期或 Codex 会话引用'}),async values=>{const questions=String(values.questionsText||'').split(/\r?\n/).map(value=>value.trim()).filter(Boolean);delete values.questionsText;await request('requirement:save',{id:p.id,input:{...input,...values,questions,cycleId:input.cycleId||p.activeCycleId}});await refresh();notify('需求已保存');},{remove:input.id?'delete-requirement':'',submitLabel:'保存需求'});
  $('modal-form').dataset.item=input.id||'';
  $('field-questionsText').maxLength=10000;
}
function requirementConfirmationForm(input){
  if(!input)throw new Error('待确认事项不存在，请刷新后重试。');const p=project();
  showForm('编辑待确认事项','保留场景和临时处理；已有结论时可标记为已解决。',field('scenario','场景',input.scenario,{required:true,type:'textarea',rows:3})+field('workaround','临时处理办法',input.workaround,{type:'textarea',rows:3,placeholder:'没有临时办法可留空'})+field('question','要问客户的问题',input.question,{required:true,type:'textarea',rows:3})+field('status','当前状态',input.status||'待确认',{type:'select',values:['待确认','已解决']})+field('resolution','确认结果',input.resolution,{type:'textarea',rows:3,placeholder:'确认后的结论；未解决可留空'})+requirementTimeMarkup(input)+requirementSourceMarkup(p,input),async values=>{
    await request('requirement:confirmation-save',{id:p.id,input:{id:input.id,scenario:values.scenario,question:values.question,workaround:values.workaround,status:values.status,resolution:values.resolution}});await refresh();notify('待确认事项已保存');
  },{submitLabel:'保存事项'});
}
function requirementCopyText(p){
  const {items,questions,active}=requirementView(p);if(!items.length&&!questions.length&&!active.length)throw new Error('当前时间范围内没有可复制的需求或待确认事项。');
  const time=item=>requirementTime(item.sourceLastAt)?`Codex ${requirementTime(item.sourceLastAt)}`:'暂无对话时间';
  const business=items.map(item=>`- [${item.status}] ${item.title}${item.description?`：${brief(item.description,180)}`:''}（${time(item)}）`).join('\n');
  const confirmations=active.map(item=>`- 场景：${item.scenario||'场景尚未补充'}（${time(item)}）${item.workaround?`\n  临时处理：${item.workaround}`:''}\n  待确认：${item.question}`);
  confirmations.push(...questions.map(({text,item})=>`- ${text}（${item.title}；${time(item)}）`));
  return `${p.name} · 需求摘要${requirementDate(p)?`\n日期：${requirementDate(p)}`:'\n全部日期'}\n\n业务需求\n${business||'当前范围内暂无业务需求。'}\n\n待确认问题\n${confirmations.join('\n')||'暂无已整理出的待确认问题。'}`;
}
function recordForm(input={}){
  const p=project(), draft=input.confirmed===undefined?false:input.confirmed;
  showForm(input.id?'编辑工作记录':'记录有效工作','同一天、同一事项编号会合并；跨天保留各自的进展。',`<div class="field-row">${field('date','工作日期',input.date||today(),{type:'date',required:true})}${field('issueKey','事项编号',input.issueKey,{placeholder:'例如：BUG-001',help:'同一问题多轮处理使用同一编号。'})}</div>`+field('title','事项 / 问题',input.title,{required:true,placeholder:'用一句话说明今天处理了什么'})+field('cause','原因',input.cause,{type:'textarea',placeholder:'已知原因；不适用可留空，未查明如实记录'})+field('action','处理',input.action,{type:'textarea',placeholder:'当天采取的有效行动'})+field('result','结果',input.result,{type:'textarea',rows:4,placeholder:'已经产生的成果、剩余问题或等待验证的内容'})+field('status','处理状态',input.status||'进行中',{type:'select',values:['进行中','已完成','待验证','未解决']})+`<details ${input.sourceRef||input.attachments?.length?'open':''}><summary>来源与媒体附件</summary><div class="details-body">${field('sourceRef','来源',sourceText(input.sourceRef),{type:'textarea',placeholder:'客户反馈、资料路径或 Codex 会话引用'})}${field('attachmentPaths','附件路径 / 描述',(input.attachments||[]).map(sourceText).join('\n'),{type:'textarea',placeholder:'每行一项；截图、文件或媒体可保留路径与简要描述'})}</div></details><label class="checkbox-field confirm-checkbox"><input type="checkbox" name="confirmed" ${draft?'checked':''}><span>我已核对这条工作记录</span></label>`,async values=>{const attachments=String(values.attachmentPaths||'').split('\n').map(s=>s.trim()).filter(Boolean);delete values.attachmentPaths;await request('record:save',{id:p.id,input:{...input,...values,confirmed:!!$('modal-form').elements.confirmed.checked,attachments,cycleId:input.cycleId||p.activeCycleId}});await refresh();notify('工作记录已保存');},{remove:input.id?'delete-record':'',submitLabel:'保存工作记录'});
  $('modal-form').dataset.item=input.id||'';
}
function deliveryForm(){const p=project();showForm('记录交付','记下真实交付，不自动推定客户验收。',`<div class="field-row">${field('version','版本名称','',{required:true,placeholder:'例如：第一版 / v0.2'})}${field('date','交付日期',today(),{type:'date',required:true})}</div>`+field('description','交付内容与待验证事项','',{type:'textarea',rows:4,required:true})+field('path','交付文件 / 目录路径','',{placeholder:'选填'})+field('status','交付状态','已交付',{type:'select',values:['已交付','待客户验证','客户验收通过']}),async values=>{await request('delivery:add',{id:p.id,input:values});await refresh();notify('交付已记录');});}
function pasteMaterialForm(){const p=project();showForm('粘贴收录','文字按日期保存；收录剪贴板图片时，文字区留空。',field('description','用途介绍','',{placeholder:'例如：客户补充的字段规则'})+field('text','文字内容','',{type:'textarea',rows:8,placeholder:'粘贴客户消息、会议补充或问题说明。\n\n如果剪贴板里是图片，留空后点击收录。'}),async values=>{await request('file:paste',{id:p.id,...values});await refresh();notify('补充资料已收录');},{submitLabel:'收录资料'});}
const noteBody=text=>text.replace(/^---\r?\n[\s\S]*?\r?\n---(?:\r?\n|$)/,'');
async function filePreview(fileId){
  const p=project(),f=p.files.find(f=>f.id===fileId);if(!f)return;
  const result=await request('file:preview',{id:p.id,fileId});
  if(project()?.id!==p.id||route!=='files')return;
  if(state.obsidian&&f.ext==='.md'&&typeof result.text==='string'&&result.text.trim()){
    $('preview-content').innerHTML=`<div class="dialog-head"><h2>${esc(f.name)}</h2><button class="icon-btn" data-action="close-preview" aria-label="关闭预览">${icon('close',17)}</button></div><div class="preview-body markdown-body">${renderMarkdown(noteBody(result.text))}</div><div class="dialog-footer">${actionButton('open-file','打开原文件','file',`data-file="${esc(f.id)}"`,'primary')}</div>`;
    if(!$('preview-dialog').open)$('preview-dialog').showModal();
    return;
  }
  const body=result.type==='image'&&result.dataUrl?`<img class="preview-image" src="${esc(result.dataUrl)}" alt="${esc(f.name)}">`:result.type==='text'||(typeof result.text==='string'&&result.text.trim())?`<pre class="preview-text">${esc(result.text)}</pre>`:`<div class="notice">${esc(result.message||'此格式暂不支持内置预览，可打开原文件或复制路径交给 Codex。')}</div>${f.description?`<p class="preview-text">${esc(f.description)}</p>`:''}`;
  $('preview-content').innerHTML=`<div class="dialog-head"><div><h2>${esc(f.name)}</h2><p>${esc(f.description||'尚未添加用途介绍')}</p></div><button class="icon-btn" data-action="close-preview" aria-label="关闭预览">${icon('close',17)}</button></div><div class="preview-body"><div class="preview-path">${esc(f.path)}</div>${body}${result.truncated?'<div class="notice warning preview-warning">仅预览部分正文，完整内容请打开原文件。</div>':''}</div><div class="dialog-footer">${actionButton('copy-file-path','复制路径','copy',`data-file="${esc(f.id)}"`)}${actionButton('open-file','打开原文件','file',`data-file="${esc(f.id)}"`,'primary')}</div>`;
  $('preview-dialog').showModal();
}
async function bindCodex(){
  const p=project();const result=await request('codex:list',{id:p.id});
  const threads=Array.isArray(result)?result:Array.isArray(result?.threads)?result.threads:[];
  const candidates=threads.length||!Array.isArray(result?.candidates)?[]:result.candidates;
  const nearby=!threads.length&&!!candidates.length,options=nearby?candidates:threads;
  const directory=`<div class="notice source-line" id="codex-current-directory">当前开发目录：<span class="mono">${esc(p.devDir||'尚未设置')}</span></div>`;
  const guidance=nearby?'<div class="notice warning" id="codex-candidate-notice">找到相近目录的会话，请手动选择。关联后，项目开发目录会改为所选会话目录，原始资料目录保持不变；开发成果关注范围会按新目录校正。</div>':'';
  const choices=options.length?options.map((t,i)=>{
    const id=t.id||t.threadId,cwd=t.cwd||t.path||t.projectPath||'';
    const checked=!nearby&&(id===p.codex?.threadId||(!p.codex?.threadId&&i===0));
    const relation=nearby?`会话在${t.relation==='parent'?'上':'下'} ${t.distance===2?2:1} 级目录`:(t.pathMatch||t.matchesProject?'匹配开发目录':'');
    return `<label class="thread-option"><input type="radio" name="threadId" value="${esc(id)}" ${checked?'checked':''} ${nearby?'':'required'}><strong>${esc(t.title||t.name||'未命名会话')}${t.archived?' · 已归档':''}</strong><small>${nearby?'会话目录：':''}${esc(cwd)}</small>${relation?`<small>${esc(relation)}</small>`:''}<small>${esc(id)}${t.updatedAt?` · ${dayLabel(t.updatedAt)}`:''}</small></label>`;
  }).join(''):empty('没有找到可关联会话','请核对项目开发目录是否为 Codex 会话使用的仓库根目录，或改为对应会话目录后重新关联。也请确认 Codex 已在本机创建该会话。','','codex');
  showForm('选择 Codex 会话','确认项目入口后，整理会接续同一开发目录的当日会话，包含已归档会话。',directory+guidance+choices,async values=>{
    if(!values.threadId)throw new Error('请先选择一个会话。');
    if(!options.some(t=>(t.id||t.threadId)===values.threadId))throw new Error('请选择列表中的会话。');
    await request('codex:bind',{id:p.id,threadId:values.threadId,...(nearby?{adoptCwd:true}:{})});
    codexResult=null;originalOpen=false;codexUpdated=false;await refresh();
    notify(nearby?'会话已关联，开发目录已同步修正':'会话入口已保存，点击整理时读取当日对话');
  },{submitLabel:'关联会话'});
  if(!options.length)$('modal-form').querySelector('[type=submit]').disabled=true;
}
async function handleAction(action,target){
  const p=project(),id=p?.id,fileId=target.dataset.file;
  switch(action){
    case 'new-project':projectForm();break;
    case 'edit-project':projectForm(true);break;
    case 'manage-projects':projectManager();break;
    case 'archive-project':
    case 'restore-project':{
      const archived=action==='archive-project',projectId=target.dataset.projectId;
      await request(archived?'project:archive':'project:restore',{id:projectId});resetOriginalConversation();await refresh();
      if($('project-manager-content')){
        $('project-manager-content').innerHTML=projectManagerMarkup();
        [...$('project-manager-content').querySelectorAll('button')].find(button=>button.dataset.projectId===projectId)?.focus();
      }
      notify(archived?'项目已归档，历史记录保留':'项目已恢复关注');break;
    }
    case 'close-dialog':closeForm();break;
    case 'close-preview':$('preview-dialog').close();break;
    case 'choose-directory':{const path=await request('dialog:directory');if(path)$(`field-${target.dataset.field}`).value=path;break;}
    case 'compact':await request('window:compact');break;
    case 'record-meeting':await request('window:meeting-panel');break;
    case 'scan':await refreshMaterials();break;
    case 'add-files':{const result=await request('file:add',{id,kind:'补充资料'});if(result){await refresh();notify('补充资料已收录');}break;}
    case 'paste-material':pasteMaterialForm();break;
    case 'preview-file':await filePreview(fileId);break;
    case 'copy-file-path':await request('file:copy-path',{id,fileId});notify('文件路径已复制');break;
    case 'copy-file':await request('file:copy',{id,fileId});notify('文件已复制，可粘贴到 Codex 或文件夹');break;
    case 'open-file':await request('file:open',{id,fileId});break;
    case 'edit-file':{const f=p.files.find(f=>f.id===fileId);showForm('资料用途介绍',f.name,field('description','用途介绍',f.description,{type:'textarea',rows:5,placeholder:'这份文件是什么，用于哪个业务或测试场景'}),async values=>{await request('file:update',{id,fileId,patch:values});await refresh();notify('资料介绍已保存');});break;}
    case 'copy-directory':await request('path:copy',{id,kind:target.dataset.kind});notify('目录路径已复制');break;
    case 'open-directory':await request('path:open',{id,kind:target.dataset.kind});break;
    case 'new-requirement':requirementForm();break;
    case 'today-requirement-filter':await saveRequirementFilter('','today');break;
    case 'clear-requirement-filter':await saveRequirementFilter('','all');break;
    case 'edit-requirement-confirmation':requirementConfirmationForm((p.requirementConfirmations||[]).find(item=>item.id===target.dataset.confirmation));break;
    case 'copy-requirements':await request('clipboard:text',{text:requirementCopyText(p)});notify('需求摘要已复制');break;
    case 'edit-requirement':requirementForm(p.requirements.find(r=>r.id===target.dataset.item));break;
    case 'delete-requirement':await request('requirement:remove',{id,requirementId:$('modal-form').dataset.item});closeForm();await refresh();notify('需求已删除');break;
    case 'new-record':recordForm();break;
    case 'edit-record':{const date=recordSingleDate();if(date&&oldDailyVersion(p,date))throw new Error('历史版本保留原样，请切换到最新版本。');recordForm((date?dailyViewProject(p,date):p).records.find(r=>r.id===target.dataset.item));break;}
    case 'delete-record':await request('record:remove',{id,recordId:$('modal-form').dataset.item});closeForm();await refresh();notify('工作记录已删除');break;
    case 'clear-record-date':recordDate='';recordEndDate='';await refresh();break;
    case 'export-records':{if(recordExporting)break;const query=recordQuery(p);recordExporting=true;renderRecords(p);try{const output=await request('record:export',{id,...query});if(output)notify('工作记录表格已导出');}finally{recordExporting=false;if(route==='records'&&project())renderRecords(project());}break;}
    case 'new-cycle':showForm('新建交付周期','当前周期结束后，新的明确交付目标进入下一周期。',field('name','周期名称','',{required:true,placeholder:'例如：第二阶段 / 报表功能交付'}),async values=>{await request('cycle:start',{id,name:values.name});await refresh();notify('新周期已建立');});break;
    case 'new-delivery':deliveryForm();break;
    case 'save-report':{if(oldDailyVersion(p,reportDate))throw new Error('历史版本保留原样，请切换到最新版本。');const date=reportDate,key=reportKey(p,date),text=currentReportText(p,date);await request('report:save',{id,date,text});reportDrafts.delete(key);reportGenerated.delete(key);await refresh();notify('日报已保存');break;}
    case 'copy-report':{const text=currentReportText(p);if(!text.trim())throw new Error('日报内容为空，请先生成或填写。');await request('clipboard:text',{text});notify('日报已复制');break;}
    case 'export-report':{const date=reportDate,text=currentReportText(p,date);if(!text.trim())throw new Error('日报内容为空，请先生成或填写。');const output=await request('report:export',{id,date,text});if(output)notify('日报已导出');break;}
    case 'edit-report':case 'preview-report':{const key=reportKey(p),text=currentReportText(p);if(text!==reportText(p))reportDrafts.set(key,text);reportModes.set(key,action==='edit-report'?'edit':'preview');renderReports(p);(action==='edit-report'?$('report-text'):$('report-preview-mode'))?.focus({preventScroll:true});break;}
    case 'show-day-records':recordDate=reportDate;recordEndDate=reportDate;route='records';await refresh();break;
    case 'open-report':reportDate=target.dataset.date;await refresh();break;
    case 'bind-codex':await bindCodex();break;
    case 'show-codex-date':selectCodexDate(target.dataset.date);await refresh();break;
    case 'refresh-release-log':await refresh();break;
    case 'copy-release-log': {
      const release = state.releaseLog?.releases?.find(item => item.version === target.dataset.version);
      if (!release?.changes.length) throw new Error('该版本暂无可复制的更新内容。');
      const text = release.changes.map(change => `- **${change.category}：** ${change.text}`).join('\n');
      await request('clipboard:text', { text });
      notify(`v${release.version} 更新内容已复制`);
      break;
    }
    case 'daily-current':await organizeDaily(false,today());break;
    case 'recover-record-date':{const date=recordSingleDate();if(validDate(date)&&date<today())await organizeDaily(false,date,true);break;}
    case 'daily-all':await organizeDaily(true,today());break;
    case 'daily-report-all':{const date=route==='reports'?reportDate:today(),drafts=state.projects.filter(proj=>reportDrafts.has(reportKey(proj,date))||(reportGenerated.get(reportKey(proj,date))?.explicit&&reportGenerated.get(reportKey(proj,date))?.signature===reportSignature(proj,date))).map(proj=>({id:proj.id,text:currentReportText(proj,date)})),value=await request('daily:report-all',{date,drafts});showForm('全部项目日报',value.date,`${value.pendingProjects?.length?`<div class="notice warning">${esc(value.pendingProjects.join('、'))} 还有未整理内容，当前显示已保存成果。</div>`:''}<div class="markdown-body">${renderMarkdown(value.text)}</div>`,async()=>{await request('clipboard:text',{text:value.text});notify('已复制全部项目日报');},{submitLabel:'复制日报'});break;}
    case 'material-folder-copy':await request('material:folder-copy-path',{id,targetId:target.dataset.target});notify('目录路径已复制');break;
    case 'material-folder-open':await request('material:folder-open',{id,targetId:target.dataset.target});break;
    case 'material-edit-tags':await materialTagForm(target.dataset.target);break;
    case 'material-settings':await materialSettingsForm();break;
    case 'model-settings':await modelSettingsForm();break;
    case 'summary-rules':await summaryRulesForm();break;
    case 'summary-preset':await summaryPresetForm();break;
    case 'local-data':await localDataForm();break;
    case 'data-open':await request('data:open');break;
    case 'data-copy':await request('data:copy-path');notify('本地数据路径已复制');break;
    case 'test-model':if(modalTest)await modalTest();break;
    case 'edit-summary-record':{const item=summaryFor(p,codexDate)?.items?.[Number(target.dataset.summary)];if(!item||summaryDismissed(p,codexDate,item))throw new Error('这项摘要已更新或移除，请刷新后重试。');const record=summaryRecordFor(p,codexDate,item);recordForm(record||{...item,date:codexDate,confirmed:false,origin:{threadId:p.codex.threadId,turnId:item.turnIds?.[0]||''}});break;}
    case 'capture-draft-record':{const draft={...codexResult.drafts.records[Number(target.dataset.draft)]};delete draft.id;recordForm({...draft,status:draft.status==='待确认'?'进行中':draft.status,confirmed:false});break;}
    case 'capture-draft-requirement':{const draft={...codexResult.drafts.requirements[Number(target.dataset.draft)]};delete draft.id;requirementForm(draft);break;}
    case 'capture-record':{const turn=codexResult.turns[Number(target.dataset.turn)];recordForm({date:turn.date||today(),title:String(turn.userText||'').split('\n')[0].slice(0,100),result:turn.assistantText||'',sourceRef:sourceText(turn.sourceRef)||`Codex ${p.codex.threadId} · ${turn.id}`,attachments:turn.attachments||[],confirmed:false,origin:{threadId:p.codex.threadId,turnId:turn.id}});break;}
    case 'capture-requirement':{const turn=codexResult.turns[Number(target.dataset.turn)];requirementForm({title:String(turn.userText||'').split('\n')[0].slice(0,100),description:turn.assistantText||'',sourceRef:sourceText(turn.sourceRef)||`Codex ${p.codex.threadId} · ${turn.id}`});break;}
    case 'paste-record':showForm('粘贴有效内容','粘贴结论后，进入工作记录表单精简并核对。',field('text','有效结论','',{type:'textarea',rows:10,required:true}),async values=>{setTimeout(()=>recordForm({result:values.text,confirmed:false,origin:'paste'}),0);},{submitLabel:'整理为工作记录'});break;
  }
}

document.addEventListener('click',async event=>{
  const markdownLink=event.target.closest('.markdown-body a');if(markdownLink){event.preventDefault();const url=markdownLink.getAttribute('href');if(url){try{await request('link:open',{url});}catch(error){notify(error.message||String(error),true);}}return;}
  const nav=event.target.closest('[data-route]');if(nav){event.preventDefault();route=nav.dataset.route;renderNavigation();await refreshHistoryView();return;}
  const target=event.target.closest('[data-action]');if(!target||target.disabled)return;event.preventDefault();
  const action=target.dataset.action;target.disabled=true;try{await handleAction(action,target);}catch(error){notify(error.message||String(error),true);}finally{if(target.isConnected)target.disabled=false;}
});
document.addEventListener('auxclick',async event=>{const link=event.target.closest('.markdown-body a');if(!link)return;event.preventDefault();const url=link.getAttribute('href');if(event.button===1&&url){try{await request('link:open',{url});}catch(error){notify(error.message||String(error),true);}}});
document.addEventListener('submit',async event=>{
  if(event.target.id!=='modal-form')return;event.preventDefault();const form=event.target;if(!form.reportValidity())return;
  const submit=form.querySelector('[type=submit]');if(submit.disabled)return;const handler=modalSubmit;if(!handler)return;
  submit.disabled=true;$('form-error').classList.remove('show');
  try{const values=Object.fromEntries(new FormData(form));await handler(values);closeForm();}catch(error){if($('form-error')){$('form-error').textContent=error.message||String(error);$('form-error').classList.add('show');$('form-error').focus();}}finally{if(submit.isConnected)submit.disabled=false;}
});
document.addEventListener('click',event=>{const folder=event.target.closest('[data-material-folder]'),tag=event.target.closest('[data-material-tag]');if(folder&&project()){materialFolders.set(project().id,folder.dataset.materialFolder);fileQuery='';fileGroup='';fileTag='';if($('file-search'))$('file-search').value='';if($('file-group'))$('file-group').value='';renderFileRows();}else if(tag&&project()){fileTag=tag.dataset.materialTag;renderFileRows();}});
document.addEventListener('input',event=>{
  if(event.target.id==='file-search'){fileQuery=event.target.value;renderFileRows();}
  if(event.target.id==='report-text'&&event.target.dataset.reportKey){reportDrafts.set(event.target.dataset.reportKey,event.target.value);if($('report-draft-note')){$('report-draft-note').textContent='编辑中的草稿';$('report-draft-note').classList.add('edited');}}
});
document.addEventListener('change',async event=>{
  const el=event.target;
  if(el.id==='project-select'){try{await request('project:select',{id:el.value,compact:true});fileQuery='';fileKind='';fileDate='';fileGroup='';fileTag='';await refresh();}catch(error){notify(error.message,true);}return;}
  if(el.id==='file-tag'){fileTag=el.value;renderFileRows();}
  if(el.id==='file-group'){fileGroup=el.value;renderFileRows();}
  if(el.id==='file-kind'){fileKind=el.value;renderFileRows();}
  if(el.id==='file-date'){fileDate=el.value;renderFileRows();}
  if(el.id==='organize-mode'){organizeMode=el.value;return;}
  if(el.id==='daily-version'){
    const p=project(),date=el.dataset.date,key=dailyVersionKey(p,date);
    if(el.value===dailyVersionOptions(p,date).at(-1)?.id)dailyVersionSelections.delete(key);
    else dailyVersionSelections.set(key,el.value);
    await refreshHistoryView('daily-version');return;
  }
  if(el.id==='requirement-after'){try{await saveRequirementFilter(el.value);}catch(error){notify(error.message||String(error),true);}}
  if(el.id==='record-history'){if(el.value){recordDate=el.value;recordEndDate=el.value;await refreshHistoryView();}return;}
  if(el.id==='report-history'){if(el.value){reportDate=el.value;await refreshHistoryView();}return;}
  if(el.id==='requirement-history'){if(el.value){try{await saveRequirementFilter(el.value);}catch(error){notify(error.message||String(error),true);}}return;}
  if(el.id==='record-date'){recordDate=el.value;await refreshHistoryView('record-date');}
  if(el.id==='record-end-date'){recordEndDate=el.value;await refreshHistoryView('record-end-date');}
  if(el.id==='report-date'){reportDate=el.value||today();await refreshHistoryView('report-date');}
  if(el.id==='codex-date'||el.id==='codex-history'){if(!el.value)return;selectCodexDate(el.value);await refreshHistoryView('codex-date');}
});
$('add-project').addEventListener('click',()=>projectForm());
$('compact-button').addEventListener('click',async()=>{try{await request('window:compact');}catch(e){notify(e.message,true);}});
$('compact-icon').innerHTML=icon('ball',17);
$('topbar-model-action').innerHTML=actionButton('model-settings','模型设置','edit','','topbar-model-settings');
function updateTodayLabel(){$('today-label').textContent=new Intl.DateTimeFormat('zh-CN',{timeZone:'Asia/Shanghai',month:'long',day:'numeric',weekday:'long'}).format(new Date());}
updateTodayLabel();
$('form-dialog').addEventListener('cancel',()=>{const key=$('field-apiKey');if(key)key.value='';modalSubmit=null;modalTest=null;});
$('form-dialog').addEventListener('close',()=>{const key=$('field-apiKey');if(key)key.value='';modalTest=null;renderDeferredMaterials();});
$('preview-dialog').addEventListener('close',renderDeferredMaterials);
let dragDepth=0;
document.addEventListener('dragover',event=>{if(event.dataTransfer?.types.includes('Files')){event.preventDefault();event.dataTransfer.dropEffect='copy';}});
document.addEventListener('dragenter',event=>{if(state.obsidian||!event.dataTransfer?.types.includes('Files')||!project())return;event.preventDefault();dragDepth++;if(!$('drag-overlay')){const overlay=document.createElement('div');overlay.id='drag-overlay';overlay.className='drag-overlay';overlay.textContent='松开文件，收录为补充资料';document.body.append(overlay);}});
document.addEventListener('dragleave',()=>{dragDepth=Math.max(0,dragDepth-1);if(!dragDepth)$('drag-overlay')?.remove();});
document.addEventListener('drop',async event=>{event.preventDefault();dragDepth=0;$('drag-overlay')?.remove();if(state.obsidian||!project()||!event.dataTransfer?.files.length)return;try{const paths=[...event.dataTransfer.files].map(file=>window.fde.getPathForFile(file)).filter(Boolean);if(!paths.length)throw new Error('无法取得文件路径，请使用“导入补充资料”。');await request('file:add',{id:project().id,paths,kind:'补充资料'});await refresh();notify('拖入的资料已收录');}catch(error){notify(error.message,true);}});
let changeTimer;
window.addEventListener('fde-access-restored',()=>void refreshHistoryView());
function clearPrivateView(){
  dailyVersionSelections.clear();
  meetingHistory.clear();
  renderedViewKey='';$('workspace').inert=false;
  state={projects:[],settings:{}};reportDrafts.clear();reportGenerated.clear();reportModes.clear();resetOriginalConversation();
  $('workspace').replaceChildren();$('project-select').replaceChildren();$('breadcrumb-project').textContent='个人档案已锁定';
  for(const id of ['form-dialog','preview-dialog']){$(id)?.close();$(id)?.firstElementChild?.replaceChildren();}
}
window.fde?.onChange(event=>{
  if(event?.meetingTabRequested){route='meetings';meetingHistory.select(event.meetingId,event.prepareMinutes?event.projectId:null);void refreshHistoryView();}
  else if(route==='meetings'&&(event?.meetingsUpdated===project()?.id||event?.meetingSpeechChanged))void meetingHistory.changed();
  else if(route==='files'&&event?.meetingArchiveUpdated===project()?.id)void refreshHistoryView();
});
function scheduleRefresh(){
  clearTimeout(changeTimer);
  if(document.hidden)return;
  changeTimer=setTimeout(async()=>{
    if(document.hidden)return;
    try{await refresh(!$('form-dialog').open&&!$('preview-dialog').open);}
    catch(error){notify(error.message,true);}
  },100);
}
document.addEventListener('visibilitychange',()=>{
  scheduleRefresh();
  if(!document.hidden&&route==='meetings')void meetingHistory.changed();
});
window.fde?.onChange(event=>{
  if(event?.accessDenied){clearTimeout(changeTimer);refreshSequence++;clearPrivateView();return;}
  if(event?.meetingTabRequested||event?.meetingsUpdated||event?.meetingRecordingChanged||event?.meetingSpeechChanged)return;
  if(event?.warning)notify(event.warning,true);
  if(event?.dayChanged){
    updateTodayLabel();
    const previous=uiDay;uiDay=event.dayChanged;
    if(reportDate===previous)reportDate=uiDay;
    if(codexDate===previous){codexDate=uiDay;codexDateSelections.delete(codexContext);}
    if(recordDate===previous&&recordEndDate===previous){recordDate=uiDay;recordEndDate=uiDay;}
  }
  if(event?.codexUpdated===project()?.id)codexUpdated=true;
  scheduleRefresh();
});
try{await refresh();}catch(error){$('workspace').innerHTML=empty('工作台暂时无法打开',error.message,actionButton('reload','重试','refresh'));document.addEventListener('click',event=>{if(event.target.closest('[data-action=reload]'))location.reload();});}






