'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const AdmZip = require('adm-zip');
const { _electron: electron } = require('playwright');
const { Store } = require('../src/core/store.cjs');
const { MeetingStore } = require('../src/core/meeting-store.cjs');

const root = path.resolve(__dirname,'..');
const pause = delay => new Promise(resolve=>setTimeout(resolve,delay));
async function until(check, message){for(let i=0;i<125;i++){if(await check())return;await pause(100);}throw new Error(message);}

async function run(){
  const out=path.join(root,'test-output');fs.mkdirSync(out,{recursive:true});
  const runDir=fs.mkdtempSync(path.join(out,'meetings-'));
  const data=path.join(runDir,'data');
  const store=new Store(data),meetings=new MeetingStore({projectFolder:id=>store.projectFolder(id)});
  const makeProject=name=>{
    const sourceDir=path.join(runDir,name,'source'),devDir=path.join(runDir,name,'dev');
    fs.mkdirSync(sourceDir,{recursive:true});fs.mkdirSync(devDir,{recursive:true});
    return store.createProject({name,sourceDir,devDir,indexArtifacts:false});
  };
  const a=makeProject('会议归属甲'),b=makeProject('会议归属乙');
  store.setSettings({activeProjectId:a.id,summaryPreset:{instructions:'只写确认的决定，句子简短。'}});
  store.upsertRequirement(a.id,{title:'侧栏计数样例'});
  const first=meetings.openRecording({projectId:a.id,title:'已有历史会议',startedAt:'2026-11-09T03:00:00Z'});
  meetings.appendRecording({projectId:a.id,id:first.id,bytes:Buffer.alloc(64000)});
  meetings.finishRecording({projectId:a.id,id:first.id});
  meetings.saveTranscript(a.id,first.id,[{startMs:0,endMs:850,speaker:'说话人 1',text:'本期范围保留规则管理。'},{startMs:900,endMs:1600,speaker:'说话人 2',text:'同意，客户验收日期仍待确认。'}]);
  const sampleWav=process.env.FDE_MEETING_SMOKE_WAV,models=process.env.FDE_MEETING_SMOKE_MODELS;
  let sample;
  if(sampleWav&&models){
    fs.symlinkSync(fs.realpathSync(models),path.join(runDir,'会议语音模型'),'junction');
    const wav=fs.readFileSync(sampleWav);
    assert.equal(wav.toString('ascii',0,4),'RIFF');
    let offset=12;
    while(offset+8<wav.length&&wav.toString('ascii',offset,offset+4)!=='data'){
      const size=wav.readUInt32LE(offset+4);offset+=8+size+(size%2);
    }
    assert.equal(wav.toString('ascii',offset,offset+4),'data');
    sample=meetings.openRecording({projectId:a.id,title:'公开样本离线转写',startedAt:'2026-11-08T03:00:00Z'});
    meetings.appendRecording({projectId:a.id,id:sample.id,bytes:wav.subarray(offset+8,offset+8+wav.readUInt32LE(offset+4))});
    meetings.finishRecording({projectId:a.id,id:sample.id});
  }
  const image=path.join(runDir,'范围截图.png');
  const requests=[],errors=[];
  let modelGate,releaseModel,failModel=false;
  const server=http.createServer(async(req,res)=>{
    try{
      let body='';for await(const chunk of req)body+=chunk;
      const content=JSON.parse(body).messages.at(-1).content;
      requests.push(JSON.parse(content));
      if(modelGate)await modelGate;
      res.setHeader('content-type','application/json');
      if(failModel){res.writeHead(503).end('{}');return;}
      res.end(JSON.stringify({choices:[{finish_reason:'stop',message:{content:JSON.stringify({markdown:'## 已确认\n\n本期保留规则管理。\n\n## 待确认\n\n客户验收日期。'})}}]}));
    }catch(error){errors.push(error.message);res.writeHead(500).end('{}');}
  });
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  const model={enabled:true,provider:'compatible',baseUrl:`http://127.0.0.1:${server.address().port}/v1`,model:'local-fixture'};
  store.saveSummarizerSettings(model);
  const env={...process.env,FDE_TEST:'1',FDE_DATA_DIR:data};delete env.ELECTRON_RUN_AS_NODE;
  const argumentsFor=()=>[...(process.env.FDE_SMOKE_EXECUTABLE?[]:[root]),'--use-fake-device-for-media-stream'];
  const checks=[];const check=(value,label)=>{assert.ok(value,label);checks.push(label);};
  let app,workbench,fly;
  const request=(page,action,payload={})=>page.evaluate(({action,payload})=>window.fde.request(action,payload),{action,payload});
  const workbenchButton=name=>workbench.getByRole('button',{name,exact:true});
  async function oneGenerationButton(name){
    const button=workbenchButton(name);
    await button.waitFor();
    assert.equal(await workbench.locator('.meeting-processing button').filter({hasText:/转写|生成.*纪要/}).count(),1);
    return button;
  }
  async function stubSpeech(){
    await app.evaluate(({app})=>{
      const path=process.getBuiltinModule('node:path');
      const load=process.getBuiltinModule('node:module').createRequire(path.join(app.getAppPath(),'package.json'));
      const {MeetingSpeech}=load('./desktop/meeting-speech.cjs');
      globalThis.fdeSpeechRuns=0;
      MeetingSpeech.prototype.status=()=>({available:true,runtimeAvailable:true});
      MeetingSpeech.prototype.transcribe=()=>{
        const run=++globalThis.fdeSpeechRuns;
        return new Promise(resolve=>{globalThis.fdeSpeechDone=()=>resolve([
          {startMs:0,endMs:400,speaker:'说话人 1',text:run===1?'确认会议背景任务。':'确认重新转写任务。'},
        ]);});
      };
    });
  }
  async function open(){
    app=await electron.launch({executablePath:process.env.FDE_SMOKE_EXECUTABLE||require('electron'),args:argumentsFor(),env,timeout:40000});
    await until(()=>{workbench=app.windows().find(win=>win.url().endsWith('/index.html'));fly=app.windows().find(win=>win.url().endsWith('/float.html'));return workbench&&fly;},'未找到会议工作台和悬浮窗');
    for(const page of [workbench,fly])page.on('pageerror',error=>errors.push(error.message));
    await workbench.locator('button[data-route=meetings]').waitFor();
  }
  try{
    await open();
    await workbench.locator('#navigation .nav-count').first().waitFor();
    for(const width of [1360,980]){
      await workbench.setViewportSize({width,height:850});
      await workbench.locator('button[data-route=meetings]').click();
      const navigation=await workbench.locator('#navigation .nav-item').evaluateAll(buttons=>buttons.map(button=>({
        iconLeft:button.querySelector('svg').getBoundingClientRect().left,
        labelLeft:button.querySelector('span').getBoundingClientRect().left,
        badgeRight:button.querySelector('.nav-count')?.getBoundingClientRect().right,
        itemRight:button.getBoundingClientRect().right,
        current:button.getAttribute('aria-current'),
      })));
      check(navigation.length===7&&navigation.at(-1).current==='page'&&
        navigation.some(item=>item.badgeRight)&&navigation.some(item=>!item.badgeRight)&&
        navigation.every(item=>Math.abs(item.iconLeft-navigation[0].iconLeft)<1&&Math.abs(item.labelLeft-navigation[0].labelLeft)<1&&
          (!item.badgeRight||Math.abs(item.itemRight-item.badgeRight-15)<1)),`工作台侧栏在 ${width}px 下图标和文字左对齐，计数靠右`);
    }
    const pixels=await app.evaluate(({dialog,nativeImage},{output,image,separator})=>{
      dialog.showSaveDialog=async(_window,options)=>({canceled:false,filePath:output+separator+options.defaultPath});
      dialog.showOpenDialog=async()=>({canceled:false,filePaths:[image]});
      return [...nativeImage.createFromBitmap(Buffer.from([0,128,64,255]),{width:1,height:1}).toPNG()];
    },{output:runDir,image,separator:path.sep});
    fs.writeFileSync(image,Buffer.from(pixels));
    await workbench.locator('button[data-route=meetings]').click();
    await workbench.getByRole('heading',{name:'已有历史会议'}).waitFor();
    await workbench.getByText('2 个说话人标签',{exact:false}).waitFor();
    check(await (await oneGenerationButton('生成纪要')).isEnabled(),'已有转写时只有一个生成入口');
    await workbench.getByRole('button',{name:'图文原稿',exact:true}).click();
    check((await workbench.locator('.meeting-transcript').innerText()).includes('说话人 2'),'历史会议按时间和说话人显示转写');
    await workbench.getByRole('button',{name:'添加图片'}).click();
    try{await workbench.getByRole('list',{name:'已添加图片'}).waitFor({timeout:7000});}
    catch(error){throw new Error(`配图未显示：${await workbench.locator('.meeting-page-error').innerText()||error.message}`);}
    await workbench.getByRole('button',{name:'下载图文原稿'}).click();
    const fileWithExtension=ext=>fs.readdirSync(runDir).find(file=>file.endsWith(ext));
    await until(()=>fileWithExtension('.zip'),'图文原稿未保存');
    const zip=new AdmZip(path.join(runDir,fileWithExtension('.zip')));
    check(zip.readAsText('会议原稿.md').includes('说话人 2')&&zip.getEntries().some(item=>/^images\/.+\.png$/.test(item.entryName)),'原稿 ZIP 包含带说话人的 Markdown 和实际图片');
    await workbench.getByRole('button',{name:'下载音频'}).click();
    let exportedAudio;
    await until(()=>{
      const file=fileWithExtension('.wav');
      if(!file)return false;
      try{exportedAudio=fs.readFileSync(path.join(runDir,file));return exportedAudio.length===64044;}
      catch(error){if(!['EBUSY','EPERM','ENOENT'].includes(error.code))throw error;return false;}
    },'音频导出未完成');
    check(exportedAudio.subarray(0,4).toString()==='RIFF','音频下载为可读 WAV');
    check(requests.length===0,'查看和下载不调用模型');
    await workbenchButton('生成纪要').click();
    await workbench.getByRole('heading',{name:'已确认'}).waitFor();
    check(requests.length===1&&await workbench.locator('#form-dialog[open]').count()===0&&
      requests[0].style.instructions.includes('句子简短')&&requests[0].segments.length===2&&!JSON.stringify(requests[0]).includes('images/'),
      '单击直接沿用已有转写和整理预设，模型请求仅含文字和会议元信息');
    await workbench.getByRole('button',{name:'下载纪要'}).click();await until(()=>fileWithExtension('.md'),'会议纪要未导出');
    check(fs.readFileSync(path.join(runDir,fileWithExtension('.md')),'utf8').includes('客户验收日期'),'会议纪要可下载');
    if(sample){
      await workbench.getByRole('button',{name:/公开样本离线转写/}).click();
      check(await (await oneGenerationButton('转写并生成纪要')).isEnabled(),'无转写时也只有一个生成入口');
      await workbenchButton('图文原稿').click();
      assert.equal((await request(workbench,'meeting:transcribe',{id:a.id,meetingId:sample.id})).busy,'transcript');
      await workbench.locator('.meeting-segment').first().waitFor({timeout:90000});
      const speakers=await workbench.locator('.meeting-segment strong').allTextContents();
      check(new Set(speakers.filter(speaker=>/^说话人 \d+$/.test(speaker))).size>=2&&
        /[\u4e00-\u9fff]/.test(await workbench.locator('.meeting-segment p').first().innerText()),'打包语音引擎可本地识别中文并标记多个说话人');
    }

    await workbench.getByRole('button',{name:'录制会议'}).click();
    await fly.getByRole('tabpanel',{name:'会议'}).waitFor();
    check(await fly.getByLabel('录音来源').inputValue()===(process.platform==='win32'?'mixed':'microphone'),'Windows 线上会议默认选择麦克风和电脑播放声');
    if(process.env.FDE_MEETING_SMOKE_MIC_ONLY==='1')await fly.getByLabel('录音来源').selectOption('microphone');
    await fly.getByLabel('会议名称').fill('悬浮窗录音样例');
    await fly.getByRole('button',{name:'开始录制'}).click();
    await until(async()=>{const state=await request(fly,'meeting:record-state');return state.status==='recording'&&state.activeMs>=400;},'虚拟麦克风未写入音频');
    await fly.getByRole('button',{name:'暂停'}).click();await fly.getByRole('button',{name:'继续'}).waitFor();
    const frozen=(await request(fly,'meeting:record-state')).activeMs;await pause(650);
    check((await request(fly,'meeting:record-state')).activeMs===frozen,'暂停时不写入音频');
    await fly.getByRole('button',{name:'继续'}).click();
    await fly.locator('#float-workbench').click();
    await until(async()=>{const state=await request(workbench,'meeting:record-state');return state.status==='recording'&&state.activeMs>frozen;},'打开工作台后录音中断');
    check((await request(workbench,'meeting:record-state')).projectId===a.id,'切换窗口保持同一次录音');
    await workbench.locator('#project-select').selectOption(b.id);
    await workbench.getByRole('button',{name:'录制会议'}).click();
    await fly.getByRole('button',{name:'完成',exact:true}).click();
    await fly.getByRole('button',{name:'查看已保存会议'}).waitFor();
    const [aRows,bRows]=await Promise.all([request(workbench,'meeting:list',{id:a.id}),request(workbench,'meeting:list',{id:b.id})]);
    const saved=aRows.find(row=>row.title==='悬浮窗录音样例');
    check(saved&&!saved.recording&&saved.durationMs>frozen&&!bRows.length,'完成时录音留在开始录制的项目');
    check(requests.length===1,'录音、导出和切换项目不调用模型');

    await stubSpeech();
    modelGate=new Promise(resolve=>{releaseModel=resolve;});
    failModel=true;
    await fly.getByRole('button',{name:'转写并生成纪要',exact:true}).click();
    await workbench.getByRole('heading',{name:'悬浮窗录音样例',exact:true}).waitFor();
    check(await (await oneGenerationButton('正在转写…')).isDisabled()&&requests.length===1&&
      await workbench.locator('#form-dialog[open]').count()===0,'悬浮窗点击一次直接启动转写，生成按钮暂停重复操作');
    await app.evaluate(({BrowserWindow})=>BrowserWindow.getAllWindows().find(win=>win.webContents.getURL().endsWith('/index.html')).minimize());
    await until(()=>app.evaluate(({BrowserWindow})=>BrowserWindow.getAllWindows().some(win=>win.webContents.getURL().endsWith('/index.html')&&win.isMinimized())),'工作台未最小化');
    const meetingDetail=()=>request(fly,'meeting:get',{id:a.id,meetingId:saved.id});
    check((await meetingDetail()).busy==='transcript','最小化后后台仍在转写');
    await app.evaluate(()=>globalThis.fdeSpeechDone());
    await until(()=>requests.length===2,'最小化后未进入纪要生成');
    check(requests[1].segments.some(segment=>segment.text==='确认会议背景任务。'),'转写完成后自动用同一场会议的文字生成纪要');
    await request(fly,'window:meetings',{id:a.id,meetingId:saved.id});
    check(await (await oneGenerationButton('正在生成纪要…')).isDisabled(),'转写结束后同一入口显示正在生成纪要');
    await request(fly,'window:compact');
    check((await meetingDetail()).busy==='minutes','收起为悬浮球后后台仍在生成纪要');
    releaseModel();
    let failed;
    await until(async()=>{failed=await meetingDetail();return !failed.busy&&failed.minutesStatus==='failed';},'未呈现纪要失败状态');
    check(failed.transcriptStatus==='ready'&&failed.segments[0].text==='确认会议背景任务。','生成纪要失败仍保留已保存的转写');
    failModel=false;
    await request(fly,'window:meetings',{id:a.id,meetingId:saved.id});
    await (await oneGenerationButton('生成纪要')).click();
    await workbench.getByRole('heading',{name:'已确认',exact:true}).waitFor();
    check(requests.length===3&&await app.evaluate(()=>globalThis.fdeSpeechRuns)===1&&
      requests[2].segments[0].text==='确认会议背景任务。','点击重试直接使用保留的转写');
    let archived;
    await until(async()=>{archived=await meetingDetail();return !archived.busy&&archived.minutesStatus==='ready'&&archived.archiveDirectory&&
      fs.existsSync(path.join(archived.archiveDirectory,'会议纪要.md'));},'后台生成或资料归档未完成');
    const date=new Intl.DateTimeFormat('sv-SE',{timeZone:'Asia/Shanghai',dateStyle:'short'}).format(new Date(saved.startedAt));
    const supplements=path.join(store.projectFolder(a.id),'supplements',date);
    check(archived.archiveDirectory.startsWith(supplements+path.sep)&&
      fs.readFileSync(path.join(archived.archiveDirectory,'录音.wav')).equals(fs.readFileSync(meetings.assetPath(a.id,saved.id,'audio')))&&
      fs.readFileSync(path.join(archived.archiveDirectory,'转写.md'),'utf8').includes('确认会议背景任务。')&&
      fs.readFileSync(path.join(archived.archiveDirectory,'会议纪要.md'),'utf8').includes('本期保留规则管理'),
      '录音、逐字稿和纪要按上海日期写入开始录制项目的资料库');
    check(await workbench.getByRole('button',{name:'打开归档目录'}).isEnabled(),'恢复工作台能查看后台纪要和打开归档目录');

    await (await oneGenerationButton('重新生成纪要')).click();
    await oneGenerationButton('正在转写…');
    check((await meetingDetail()).minutesStatus==='ready'&&await app.evaluate(()=>globalThis.fdeSpeechRuns)===2,'重新生成会重新转写，生成中保留旧纪要');
    await app.evaluate(()=>globalThis.fdeSpeechDone());
    await until(async()=>!(await meetingDetail()).busy&&requests.length===4,'重新转写后未自动重新生成纪要');
    check(requests[3].segments[0].text==='确认重新转写任务。'&&!(await meetingDetail()).minutesNeedsRefresh,'重新生成使用最新转写');

    await app.close();app=null;
    const localOnly=meetings.openRecording({projectId:a.id,title:'未配置模型的会议'});
    meetings.appendRecording({projectId:a.id,id:localOnly.id,bytes:Buffer.alloc(32000)});
    meetings.finishRecording({projectId:a.id,id:localOnly.id});
    await open();await workbench.locator('#project-select').selectOption(a.id);await workbench.locator('button[data-route=meetings]').click();
    await workbench.getByRole('button',{name:/悬浮窗录音样例/}).waitFor();
    await workbench.getByRole('button',{name:/已有历史会议/}).click();await workbench.getByRole('heading',{name:'已确认'}).waitFor();
    check((await workbench.locator('.meeting-document').innerText()).includes('本期保留规则管理'),'重开后保留会议录音和纪要');

    await stubSpeech();
    const disabledModel=await request(workbench,'model:save',{config:{...model,enabled:false}});
    assert.equal(disabledModel.enabled,false);
    await request(fly,'window:meetings',{id:a.id,meetingId:localOnly.id});
    await workbench.getByRole('heading',{name:'未配置模型的会议',exact:true}).waitFor();
    await (await oneGenerationButton('转写并生成纪要')).click();
    await oneGenerationButton('正在转写…');
    await app.evaluate(()=>globalThis.fdeSpeechDone());
    const localMeeting=()=>request(workbench,'meeting:get',{id:a.id,meetingId:localOnly.id});
    await until(async()=>{const row=await localMeeting();return !row.busy&&row.transcriptStatus==='ready';},'无整理模型时未保存本地转写');
    check(requests.length===4&&(await localMeeting()).minutesStatus!=='ready','未配置整理模型时同一入口可以独立完成本地转写');
    await (await oneGenerationButton('生成纪要')).click();
    await workbench.getByText(/请先在模型设置中启用整理模型/).first().waitFor();
    check(requests.length===4&&await app.evaluate(()=>globalThis.fdeSpeechRuns)===1,'已有稿缺整理模型时提醒设置且不重复转写');

    check(!errors.length,'无页面或模拟模型错误');
    const result={checks,modelRequests:requests.length};fs.writeFileSync(path.join(runDir,'result.json'),JSON.stringify(result,null,2));
    console.log(JSON.stringify({checks:checks.length,modelRequests:requests.length,errors}));
  }finally{releaseModel?.();if(app)await app.close();await new Promise(resolve=>server.close(resolve));}
}

run().catch(error=>{console.error(error);process.exitCode=1;});
