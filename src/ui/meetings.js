import { esc, icon, notify, request } from './shared.js';
import { renderMarkdown } from './markdown.js';

const meetingDate = value => new Intl.DateTimeFormat('zh-CN', { timeZone:'Asia/Shanghai', dateStyle:'medium', timeStyle:'short', hourCycle:'h23' }).format(new Date(value));
const timecode = milliseconds => {
  const total = Math.floor(Math.max(0, milliseconds || 0) / 1000);
  return [Math.floor(total / 3600), Math.floor(total % 3600 / 60), total % 60].map(value => String(value).padStart(2, '0')).join(':');
};
const button = (action, label, glyph, { primary = false, disabled = false, description = '' } = {}) =>
  `<button type="button" class="btn small${primary?' primary':''}" data-meeting-action="${action}" ${disabled?'disabled':''}${description?` title="${esc(description)}" aria-description="${esc(description)}"`:''}>${glyph?icon(glyph,15):''}${label}</button>`;
const generationDescription = '转写在本机完成。生成纪要时，转写和备注会发送至已配置的整理模型。';
const notesMarkup = notes => notes.map(note => `<li><time>${timecode(note.timeMs)}</time><p>${esc(note.text)}</p></li>`).join('');

const recordingLabels = { starting:'正在开启录音', recording:'录制中', paused:'已暂停', finishing:'正在保存录音', idle:'待录制' };

export function createMeetingRecorder({ root, getProject, onState, openLibrary }) {
  let recording = {status:'idle'}, waiting = '', title = '', source = 'mixed', lastSaved = null, read = 0, error = '';
  const noteDrafts = new Map();
  let noteContext = '', pendingNote = null;
  const active = () => recording.status !== 'idle';
  const elapsed = () => {
    const observedAt = typeof recording.observedAt === 'number' ? recording.observedAt : Date.parse(recording.observedAt || '');
    return recording.activeMs + (recording.status === 'recording' && Number.isFinite(observedAt) ? Math.max(0, Date.now() - observedAt) : 0);
  };

  function draw() {
    const p = getProject();
    const current = active(), pending = Boolean(waiting || ['starting','finishing'].includes(recording.status));
    if (!root.querySelector('[data-meeting-recorder-content]')) {
      root.innerHTML = `<div class="meeting-recorder-card"><div data-meeting-recorder-content></div>
        <section class="meeting-notes" hidden><div class="meeting-note-editor"><label for="meeting-note-text">会议备注</label><textarea id="meeting-note-text" maxlength="2000" rows="3" spellcheck="false"></textarea><div class="meeting-note-actions">${button('note-add','保存备注','plus',{primary:true})}</div></div><ol class="meeting-notes-list" aria-label="已保存会议备注"></ol></section>
      </div><p class="meeting-saved" role="status" hidden></p><div class="meeting-recorder-footer"></div>`;
    }
    root.querySelector('.meeting-recorder-card').setAttribute('aria-busy',String(pending));
    root.querySelector('[data-meeting-recorder-content]').innerHTML = `
      <div class="meeting-recorder-heading"><span class="meeting-recorder-icon">${icon('microphone',20)}</span><div><h2>会议录音</h2><span class="meeting-recording-status" role="status" data-status="${esc(recording.status)}">${esc(recordingLabels[recording.status]||'待录制')}</span></div><strong class="meeting-timer" aria-label="录制时长">${timecode(elapsed())}</strong></div>
      ${current?`<div class="meeting-recorder-project">${esc(recording.projectName || recording.title || '录音将归入开始时所选项目')}</div>`:
      `<div class="meeting-recorder-fields"><label for="meeting-title">会议名称<input id="meeting-title" maxlength="120" placeholder="可留空" value="${esc(title)}"></label><label for="meeting-source">录音来源<select id="meeting-source"><option value="microphone" ${source==='microphone'?'selected':''}>麦克风</option>${recording.canRecordSystemAudio?`<option value="mixed" ${source==='mixed'?'selected':''}>麦克风 + 电脑播放声</option>`:''}</select></label></div>`}
      <div class="meeting-recorder-controls">${current ? button(recording.status==='paused'?'resume':'pause',recording.status==='paused'?'继续':'暂停',recording.status==='paused'?'play':'pause',{disabled:pending})+button('finish','完成','stop',{primary:true,disabled:pending}) : button('start','开始录制','microphone',{primary:true,disabled:pending||!p})}</div>
      ${error||recording.error?`<p class="meeting-error" role="alert">${esc(error||recording.error)}</p>`:''}`;
    const notes = current ? recording.notes || [] : lastSaved?.notes || [];
    const notePanel = root.querySelector('.meeting-notes');
    notePanel.hidden = !current && !notes.length;
    root.querySelector('.meeting-note-editor').hidden = !current;
    const nextContext = recording.meetingId || lastSaved?.id || '';
    const editor = root.querySelector('#meeting-note-text');
    if (nextContext !== noteContext) {
      noteContext = nextContext;
      editor.value = noteDrafts.get(noteContext) || '';
    }
    editor.disabled = !['recording','paused'].includes(recording.status) || waiting === 'finish';
    const saveNote = root.querySelector('[data-meeting-action="note-add"]');
    saveNote.disabled = pending || editor.disabled || !editor.value.trim();
    saveNote.setAttribute('aria-busy',String(waiting === 'note-add'));
    const list = root.querySelector('.meeting-notes-list'), noteTop = list.scrollTop;
    list.innerHTML = notesMarkup(notes);
    list.hidden = !notes.length;
    list.scrollTop = noteTop;
    const saved = root.querySelector('.meeting-saved');
    saved.hidden = !lastSaved;
    saved.textContent = lastSaved ? `${lastSaved.notice || '录音已保存'} · ${lastSaved.title}` : '';
    root.querySelector('.meeting-recorder-footer').innerHTML = `${button('library',lastSaved?'查看已保存会议':'查看会议历史','records',{disabled:!p&&!lastSaved})}${lastSaved?button('generate','转写并生成纪要','reports',{primary:true,description:generationDescription}):''}`;
    onState(recording.status);
  }

  async function saveNote() {
    const meetingId = recording.meetingId, text = (noteDrafts.get(meetingId) || '').trim();
    if (!text) return;
    if (pendingNote?.meetingId !== meetingId || pendingNote.text !== text) pendingNote = {meetingId,text,id:crypto.randomUUID()};
    const saved = await request('meeting:note-add',{id:recording.projectId,meetingId,text,noteId:pendingNote.id});
    if (recording.meetingId === meetingId) recording = {...recording,notes:saved.notes};
    if ((noteDrafts.get(meetingId) || '').trim() === text) {
      noteDrafts.delete(meetingId);
      if (noteContext === meetingId) root.querySelector('#meeting-note-text').value = '';
    }
    pendingNote = null;
  }

  async function refresh() {
    const token = ++read;
    const next = await request('meeting:record-state');
    if(token!==read)return;
    if (next.status === 'idle' && recording.meetingId && recording.notes?.length && lastSaved?.id !== recording.meetingId) {
      lastSaved = {id:recording.meetingId,projectId:recording.projectId,title:recording.title,notes:recording.notes,notice:'会议备注已保存'};
    }
    recording = next;
    draw();
  }

  root.addEventListener('input', event => {
    if (event.target.id === 'meeting-title') title = event.target.value;
    if (event.target.id === 'meeting-note-text') {
      noteDrafts.set(noteContext,event.target.value);
      root.querySelector('[data-meeting-action="note-add"]').disabled = Boolean(waiting) || !event.target.value.trim();
    }
  });
  root.addEventListener('change', event => { if (event.target.id === 'meeting-source') source = event.target.value; });
  root.addEventListener('click', async event => {
    const action = event.target.closest('[data-meeting-action]')?.dataset.meetingAction;
    if (!action || waiting) return;
    if (action === 'library' || action === 'generate') {
      try { await openLibrary(lastSaved?.projectId || getProject()?.id, lastSaved?.id, action === 'generate'); } catch (problem) { notify(problem.message,true); }
      return;
    }
    const id = action === 'start' ? getProject()?.id : recording.projectId;
    if (!id) return;
    waiting = action;
    error = '';
    draw();
    try {
      if (action === 'note-add' || action === 'finish') await saveNote();
      if (action === 'note-add') return;
      const savedNotes = recording.notes || [];
      const result = await request(`meeting:record-${action}`, action==='start'?{id,title,source:recording.canRecordSystemAudio?source:'microphone'}:{id});
      if (action === 'start') lastSaved = null;
      if (action === 'finish' && result?.id) { lastSaved={...result,projectId:id,notes:savedNotes};title=''; }
    } catch (problem) { error = problem.message; }
    finally {
      waiting = '';
      try { await refresh(); } catch (problem) { error ||= problem.message;draw(); }
      if (action === 'note-add') {
        root.querySelector('#meeting-note-text')?.focus({preventScroll:true});
        const list = root.querySelector('.meeting-notes-list');
        list.scrollTop = list.scrollHeight;
      } else root.querySelector(`[data-meeting-action="${action==='start'?'pause':action==='pause'?'resume':action==='resume'?'pause':lastSaved?'generate':'library'}"]`)?.focus({preventScroll:true});
    }
  });

  setInterval(() => {
    if (recording.status !== 'recording' || root.hidden) return;
    const timer = root.querySelector('.meeting-timer');
    if (timer) timer.textContent = timecode(elapsed());
  }, 500);
  return { draw, refresh };
}

const entryStatus = row => row.recording ? '录制中' : row.busy === 'transcript' ? '转写中' : row.busy === 'minutes' ? '生成中'
  : row.minutesNeedsRefresh ? '纪要待更新' : row.minutesStatus === 'ready' ? '已生成纪要' : row.transcriptStatus === 'ready' ? '已转写' : '待转写';

export function createMeetingHistory({ workspace, summaryDestination }) {
  let projectId = '', selectedId = '', requestedId = '', view = 'minutes', version = 0;
  let entries = [], detail = null, speech = {}, pending = '', message = '', requestedSummary = null;
  let readingKey = '', readingTop = 0;
  const root = () => workspace.querySelector('[data-meeting-history]');

  function draw() {
    const target = root();
    if (!target) return;
    const previousPane = target.querySelector('.meeting-document');
    const paneFocused = previousPane && previousPane === document.activeElement;
    if (previousPane) readingTop = previousPane.scrollTop;
    const nextKey = detail ? `${projectId}/${detail.id}/${view}` : '';
    if (nextKey !== readingKey) { readingKey = nextKey; readingTop = 0; }
    const focused = target.contains(document.activeElement) ? document.activeElement.dataset : {};
    const entriesMarkup = entries.map(row => `<button type="button" class="meeting-entry" data-meeting-select="${esc(row.id)}" aria-pressed="${selectedId===row.id}"><strong>${esc(row.title)}</strong><span>${esc(meetingDate(row.startedAt))} · ${timecode(row.durationMs)}</span><small>${esc(entryStatus(row))}</small></button>`).join('');
    target.querySelector('.meeting-history-list').innerHTML = entriesMarkup || '<p class="muted meeting-empty">本项目暂无会议记录</p>';
    target.querySelector('.meeting-history-detail').innerHTML = detail ? detailMarkup(detail) : `<div class="meeting-empty">${icon('microphone',29)}<p>${pending==='load'?'正在读取会议…':entries.length?'选择一场会议查看':'从悬浮窗开始录制，完成后将在这里保存。'}</p></div>`;
    target.querySelector('.meeting-page-error').textContent = message;
    const pane = target.querySelector('.meeting-document');
    if (pane) {
      pane.scrollTop = readingTop;
      pane.addEventListener('scroll', () => { if (pane.isConnected) readingTop = pane.scrollTop; }, { passive: true });
      if (paneFocused) pane.focus({preventScroll:true});
    }
    if (focused.meetingSelect) [...target.querySelectorAll('[data-meeting-select]')].find(item => item.dataset.meetingSelect===focused.meetingSelect)?.focus({preventScroll:true});
    if (focused.meetingView) target.querySelector(`[data-meeting-view="${focused.meetingView}"]`)?.focus({preventScroll:true});
  }

  function detailMarkup(row) {
    const busy = row.busy || pending;
    const ready = row.transcriptStatus === 'ready';
    const installed = speech.available;
    const phase = row.busy || (pending==='summarize' ? (row.generationNeedsTranscript?'transcript':'minutes') : '');
    const generateLabel = phase==='transcript' ? '正在转写…' : phase==='minutes' ? '正在生成纪要…'
      : row.generationNeedsTranscript ? (ready?'重新生成纪要':'转写并生成纪要') : '生成纪要';
    const recordingActive = row.recording;
    const archiveAction = row.archiveDirectory ? button('open-archive','打开归档目录','files') : '';
    const archiveRetry = row.archiveStatus==='failed' ? button('archive','重试归档','refresh',{disabled:pending==='archive'}) : '';
    const speakerStatus = row.speakerCount
      ? ` · ${row.speakerCount} 个说话人标签${row.segments?.some(segment=>segment.speaker==='说话人未区分')?'，部分未区分':''}`
      : ready ? ' · 说话人未区分' : '';
    const exports = button('play','播放录音','play',{disabled:recordingActive})+button('audio','下载音频','download',{disabled:recordingActive})+button('original','下载图文原稿','download',{disabled:!ready&&!(row.images||[]).length&&!row.notes?.length})+button('minutes','下载纪要','download',{disabled:row.minutesStatus!=='ready'})+archiveAction+archiveRetry;
    const processing = recordingActive ? '' : `<div class="meeting-processing">
      ${!installed?button('install',speech.installing?'正在下载语音模型…':`下载本地语音模型${speech.downloadBytes?`（${Math.round(speech.downloadBytes/1048576)} MB）`:''}`,'download',{disabled:!!busy||speech.installing||speech.runtimeAvailable===false}):''}
      ${button('summarize',generateLabel,phase?'refresh':'reports',{primary:true,disabled:!!busy||(!installed&&row.generationNeedsTranscript),description:generationDescription})}
      ${button('attach','添加图片','plus',{disabled:!!busy})}
      ${row.busy?'<span class="muted" role="status">后台处理中，可收起窗口</span>':''}
    </div>`;
    const transcribeProblem = row.transcriptError || (!installed && speech.runtimeAvailable===false ? speech.reason : '');
    return `<div class="meeting-detail-header"><h2>${esc(row.title)}</h2><p>${esc(meetingDate(row.startedAt))} · ${timecode(row.durationMs)}${speakerStatus}${row.interrupted?' · 中断后已保存':''}</p><div class="meeting-export">${exports}</div></div>
      ${processing}${transcribeProblem||row.minutesError||row.archiveError?`<p class="meeting-error" role="alert">${esc([transcribeProblem,row.minutesError,row.archiveError].filter(Boolean).join('；'))}</p>`:''}
      ${row.minutesNeedsRefresh?'<p class="meeting-error" role="status">会议内容已更新，当前显示上次生成的纪要。</p>':''}
      <div class="meeting-document-switch report-view-switch" role="group" aria-label="会议内容"><button type="button" class="btn ${view==='minutes'?'selected':''}" data-meeting-view="minutes" aria-pressed="${view==='minutes'}">会议纪要</button><button type="button" class="btn ${view==='original'?'selected':''}" data-meeting-view="original" aria-pressed="${view==='original'}">图文原稿</button></div>
      ${view==='minutes'?`<div class="meeting-document markdown-body" role="region" aria-label="会议纪要正文" tabindex="0" aria-busy="${busy==='minutes'||busy==='summarize'}">${row.minutes?renderMarkdown(row.minutes):'<p class="muted">暂无会议纪要</p>'}</div>`:
      `<div class="meeting-document" role="region" aria-label="图文原稿正文" tabindex="0"><div class="meeting-transcript" aria-busy="${phase==='transcript'}">${row.segments?.length?row.segments.map(seg=>`<div class="meeting-segment"><time>${timecode(seg.startMs)}</time><div><strong>${esc(seg.speaker)}</strong><p>${esc(seg.text)}</p></div></div>`).join(''):`<p class="muted">${ready?'未识别到可用人声':'暂无转写原文'}</p>`}</div>
      ${row.notes?.length?`<section class="meeting-original-notes"><h3>会议备注</h3><ol class="meeting-notes-list" aria-label="会议备注">${notesMarkup(row.notes)}</ol></section>`:''}
      ${row.images?.length?`<ul class="meeting-images" aria-label="已添加图片">${row.images.map(item=>`<li>${esc(item.name)}</li>`).join('')}</ul>`:''}</div>`}`;
  }

  async function load({ quiet = false } = {}) {
    const token = ++version, id = projectId;
    if (!id || !root()) return;
    if (!quiet && !detail) {pending='load';draw();}
    try {
      const [rows, config] = await Promise.all([request('meeting:list',{id}), request('meeting:speech-status')]);
      if(token!==version||!root())return;
      entries=rows;
      if (config.available && (message === speech.reason || message === '请先安装本地语音模型' || message === '请先下载本地语音模型')) message='';
      speech=config;
      selectedId = [requestedId, selectedId].find(value => entries.some(row => row.id===value)) || entries[0]?.id || '';
      requestedId = '';
      const next = selectedId ? await request('meeting:get',{id,meetingId:selectedId}) : null;
      if(token!==version||!root())return;
      detail=next;
    } catch (error) { if(token===version)message=error.message; }
    finally {
      if(token===version){
        if(pending==='load')pending='';
        draw();
        if(requestedSummary?.projectId===id&&requestedSummary.meetingId===detail?.id){
          requestedSummary=null;
          void perform('summarize');
        }
      }
    }
  }

  async function perform(action) {
    if (!action || ['load','install','summarize','attach','archive'].includes(pending)) return;
    const id = projectId, meetingId = selectedId;
    let command = { play:'play', original:'export', audio:'export', minutes:'export', install:'install-speech', summarize:'generate', attach:'attach-image', archive:'archive', 'open-archive':'open-archive' }[action];
    if (!command || (action==='summarize' && (!detail || detail.busy || detail.recording))) return;
    const destination = action==='summarize' ? summaryDestination() : undefined;
    if (action==='summarize') {
      if (!destination) {
        if (detail.transcriptStatus==='ready') {message='请先在模型设置中启用整理模型';draw();return;}
        command='transcribe';
      }
    }
    pending=action;message='';draw();
    try {
      const value = await request(`meeting:${command}`,{id,meetingId,kind:action,destination});
      if (command==='export' && value) notify('文件已保存');
      if (projectId===id&&selectedId===meetingId&&action==='summarize') {
        view=command==='transcribe'?'original':'minutes';
        if(command==='transcribe')notify('已开始本地转写。启用整理模型后可生成纪要。');
      }
    } catch (error) { if (projectId===id)message=error.message; }
    finally { if(projectId===id){pending='';await load({quiet:true});} }
  }

  function mount(project) {
    if (projectId!==project.id) { projectId=project.id;entries=[];detail=null;selectedId='';view='minutes';message='';pending=''; }
    const target = root();
    if (!target) return;
    target.addEventListener('click', async event => {
      const selection = event.target.closest('[data-meeting-select]');
      if (selection) {selectedId=selection.dataset.meetingSelect;detail=null;message='';await load();return;}
      const tab = event.target.closest('[data-meeting-view]');
      if (tab) {view=tab.dataset.meetingView;draw();return;}
      await perform(event.target.closest('[data-meeting-action]')?.dataset.meetingAction);
    });
    draw();void load({quiet:!!detail});
  }

  return { mount, select: (id, summaryProjectId) => {
    requestedId=id||'';
    requestedSummary=id&&summaryProjectId?{meetingId:id,projectId:summaryProjectId}:null;
  }, changed: () => load({quiet:true}), clear: () => {version++;projectId='';entries=[];detail=null;requestedSummary=null;readingKey='';readingTop=0;} };
}
