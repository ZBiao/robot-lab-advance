import { MotionEngine, AXES } from './lib/motion.js';
import { RobotView } from './lib/robot-view.js';
import { HeadingController } from './lib/heading.js';

const $ = id => document.getElementById(id);
const video = $('face-video');
const heading = new HeadingController(60,180);
const eventLog = [];
const sourceNames = {simulator:'模拟回执',local:'手动操作',injected:'本地注入',replay:'回放',board:'板端信号',cloud:'云端信号',pc:'PC 信号',bridge:'本地桥接'};
const eventNames = {action_started:'动作开始',stage_started:'阶段开始',simulated_arrival:'模拟到位',stage_completed:'阶段完成',action_completed:'模拟动作完成',interrupted:'动作被中断',paused:'七轴暂停',resumed:'七轴继续',stopped:'七轴停止',reset_started:'七轴归中',reset_completed:'模拟归中完成',pose_started:'手动关节目标',pose_completed:'模拟姿态到位'};
let catalog, engine, view, kind='actions', selected, currentAction=null;
let faceOwner='idle', faceGeneration=0, pausedVideo=false, resumeOnVisible=false, connected=false, knownConnection=false;
let lastFrame=performance.now(), lastUI=0, uiStageKey='';
let logFilter='all', activeInterimRow=null, activeAssistantRow=null, activeAssistantTs=0, lastUserCaptionBadge=null, boardVoiceActive=false, poseSource='local';
let logServices=null,logServiceChoices='';
const systemStatus={};
let serviceCpu={};
let serviceStatus={services:{},board_online:false,auth_required:false};
let latestEmotionLabel=null;
let latestActionCapture=null;
let actionCaptureSequence=0;
let actionTestBusy=false;
let baseTestBusy=false;
const serviceBusy=new Set();
let fixedLogAbort=null;
function stopFixedLog(message='已停止'){
  fixedLogAbort?.abort();fixedLogAbort=null;
  $('fixed-log-start').disabled=false;$('fixed-log-stop').disabled=true;
  $('fixed-log-status').textContent=message;
}
function buildFixedLog(){
  const input=$('fixed-log-command'),output=$('fixed-log-output');
  input.value='';
  const storageKey='robot-lab.fixed-log-tags.v2',nameInput=$('fixed-log-name'),tags=$('fixed-log-tags');
  const editor=$('fixed-log-editor'),addButton=$('fixed-log-add');
  editor.hidden=true;
  const follow="journalctl -u voiced -f -n 0 -o cat | grep --line-buffered";
  // grep sees raw ANSI escapes. A nonempty Rust debug list of tool tuples starts with [(.
  const routes=[
    {name:'L1 路由',command:follow+" -E 'voiced::intent.*intent L1([:[:space:]]|$)'"},
    {name:'L2 路由',command:follow+" -E 'voiced::intent.*intent L2 .*calls.*[[][(]'"},
  ];
  let saved=[{name:'DOA 转向',command:follow+" 'DOA base turn submitted'"},...routes],selectedName='';
  const selectedTags=new Set();
  try{
    const current=window.localStorage.getItem(storageKey);
    const raw=current??window.localStorage.getItem('robot-lab.fixed-log-tags.v1');
    if(raw!==null){
      const value=JSON.parse(raw);
      if(Array.isArray(value)){
        const names=new Set();
        saved=value.filter(item=>{
          if(!item||typeof item.name!=='string'||!item.name.trim()||item.name.length>40
            ||typeof item.command!=='string'||!item.command.trim()||item.command.length>2048||names.has(item.name))return false;
          names.add(item.name);return true;
        }).slice(0,50);
        // Merge only into older lists so deleted presets stay deleted after reload.
        if(current===null)for(const route of routes){
          if(saved.length<50&&!names.has(route.name))saved.push(route);
        }
      }
    }
  }catch{}
  const renderTags=()=>{
    tags.replaceChildren();
    for(const item of saved){
      const button=document.createElement('button');button.type='button';button.textContent=item.name;button.title=item.command;
      button.classList.toggle('active',selectedTags.has(item.name));button.setAttribute('aria-pressed',String(selectedTags.has(item.name)));
      button.onclick=()=>{
        if(fixedLogAbort)stopFixedLog();
        if(selectedTags.has(item.name))selectedTags.delete(item.name);else selectedTags.add(item.name);
        selectedName=item.name;nameInput.value=item.name;input.value=selectedTags.has(item.name)?item.command:'';renderTags();
        $('fixed-log-status').textContent='已选择 '+selectedTags.size+' 个标签，点击开始查看';
      };
      tags.append(button);
    }
    $('fixed-log-delete').disabled=!selectedName;
    input.required=!editor.hidden&&(selectedTags.size===0||(selectedTags.size===1&&selectedTags.has(selectedName)));
  };
  const persist=next=>{
    try{window.localStorage.setItem(storageKey,JSON.stringify(next));return true;}
    catch{$('fixed-log-status').textContent='浏览器无法保存标签，请允许本站使用本地存储';return false;}
  };
  renderTags();
  addButton.onclick=()=>{
    editor.hidden=!editor.hidden;
    addButton.textContent=editor.hidden?'添加':'收起';
    addButton.setAttribute('aria-expanded',String(!editor.hidden));
    renderTags();
    if(!editor.hidden)nameInput.focus?.();
  };
  $('fixed-log-save').onclick=()=>{
    const name=nameInput.value.trim(),command=input.value.trim();
    if(!name||name.length>40||!command||command.length>2048){$('fixed-log-status').textContent='请输入标签名称和日志命令（名称最多 40 字，命令最多 2048 字）';return;}
    const exists=saved.some(item=>item.name===name);
    if(!exists&&saved.length>=50){$('fixed-log-status').textContent='最多保存 50 个标签，请先删除不用的标签';return;}
    const next=exists?saved.map(item=>item.name===name?{name,command}:item):[...saved,{name,command}];
    if(!persist(next))return;
    saved=next;selectedName=name;selectedTags.add(name);renderTags();
    $('fixed-log-status').textContent=(exists?'已更新':'已保存')+'标签「'+name+'」';
  };
  $('fixed-log-delete').onclick=()=>{
    if(!selectedName)return;
    const next=saved.filter(item=>item.name!==selectedName);
    if(!persist(next))return;
    selectedTags.delete(selectedName);saved=next;selectedName='';nameInput.value='';renderTags();
    $('fixed-log-status').textContent='标签已删除';
  };
  $('fixed-log-stop').onclick=()=>stopFixedLog();
  $('fixed-log-clear').onclick=()=>{output.textContent='';};
  $('fixed-log-form').onsubmit=async event=>{
    event.preventDefault();
    const host=boardListing.current,command=input.value.trim();
    if(!host||!serviceStatus.board_online||serviceStatus.auth_required){$('fixed-log-status').textContent='请先连接主板';return;}
    const tasks=saved.filter(item=>selectedTags.has(item.name));
    const singleCommand=tasks.length===1&&tasks[0].name!==selectedName?tasks[0].command:command;
    if(tasks.length<=1&&!singleCommand){$('fixed-log-status').textContent='请选择日志标签，或点击添加输入命令';return;}
    const payload=tasks.length>1?{board_ip:host,commands:tasks.map(({name,command})=>({name,command}))}:{board_ip:host,command:singleCommand};
    stopFixedLog();
    const controller=new AbortController();fixedLogAbort=controller;
    $('fixed-log-start').disabled=true;$('fixed-log-stop').disabled=false;
    $('fixed-log-status').textContent='正在连接 '+host+'…';
    output.textContent='';
    let reader;
    try{
      const response=await fetch('/api/board/log-stream',{method:'POST',headers:{'Content-Type':'application/json'},
        body:JSON.stringify(payload),signal:controller.signal});
      if(!response.ok){const data=await response.json();throw new Error(data.error||'日志读取失败');}
      reader=response.body.getReader();
      const decoder=new TextDecoder();let pending='';
      while(fixedLogAbort===controller){
        const {done,value}=await reader.read();if(done)break;
        if(fixedLogAbort!==controller)break;
        pending+=decoder.decode(value,{stream:true});
        let end;
        while((end=pending.indexOf('\n'))!==-1){
          const row=pending.slice(0,end);pending=pending.slice(end+1);if(!row)continue;
          const data=JSON.parse(row);
          if(data.state==='running')$('fixed-log-status').textContent='正在查看 · '+host+(tasks.length>1?' · '+tasks.length+' 个标签':'');
          if(data.state==='ended')$('fixed-log-status').textContent='命令已结束 · 退出码 '+data.exit_code;
          if(typeof data.line==='string'){
            const follow=output.scrollHeight-output.scrollTop-output.clientHeight<40;
            output.textContent=(output.textContent+(data.label?'['+data.label+'] ':'')+data.line+'\n\n').split('\n\n').slice(-1001).join('\n\n').slice(-200000);
            if(follow)output.scrollTop=output.scrollHeight;
          }
        }
      }
      if(fixedLogAbort===controller&&$('fixed-log-status').textContent.startsWith('正在'))$('fixed-log-status').textContent='日志连接已结束';
    }catch(error){if(fixedLogAbort===controller&&error.name!=='AbortError')$('fixed-log-status').textContent=error.message;}
    finally{
      if(reader){try{await reader.cancel();}catch{}}
      if(fixedLogAbort===controller){fixedLogAbort=null;$('fixed-log-start').disabled=false;$('fixed-log-stop').disabled=true;}
    }
  };
  window.addEventListener('pagehide',()=>stopFixedLog());
}
let lastBoardOnline=null;
let latestDoa=null,doaRotation=180;
let latestDoaSource=null;
const doaDegrees=angle=>Number(angle.toFixed(1))%360||360;
function renderDoaDirection(){
  const dial=$('doa-compass'),waiting=latestDoa===null;
  dial.classList.toggle('is-waiting',waiting);
  dial.classList.toggle('is-offline',Boolean(latestDoa?.offline));
  if(waiting){$('doa-direction').textContent='等待声源';$('doa-signal-status').textContent='等待信号';return;}
  const directions=['前方','左前方','左侧','左后方','后方','右后方','右侧','右前方'];
  const degrees=latestDoa.capturedAngle===null?doaDegrees(latestDoa.angle):Math.round(latestDoa.capturedAngle);
  const text=directions[Math.floor((latestDoa.angle+180+22.5)/45)%8]+' · '+degrees+'°';
  $('doa-direction').textContent=text;
  $('doa-signal-status').textContent=latestDoa.offline?'已断开 · 上次方向':
    latestDoa.source==='fallback'?'展会模式切换 · 回正':latestDoa.source==='board'?'最新声源方向':'本地模拟方向';
  dial.title=text+'；前方 180°，左侧 270°，后方 360°，右侧 90°';
}
function observeDoa(angle,source,capturedAngle=null){
  doaRotation=angle;
  $('doa-pointer').style.transform='rotate('+doaRotation+'deg)';
  latestDoa={angle,source,capturedAngle,offline:false};renderDoaDirection();
}
function setBoardDirection(angle,source){
  heading.setTarget(angle);
  latestDoaSource=angle;
  $('base-angle').textContent=Math.round(angle)+'°';
  $('doa').value=angle;
  $('base-target').textContent='目标 '+Math.round(angle)+'°';
  observeDoa(angle,source,angle);
}
function disconnectDoa(){if(latestDoa){latestDoa.offline=true;renderDoaDirection();}}
function resetDoaDirection(){latestDoa=null;latestDoaSource=null;$('base-angle').textContent='—';doaRotation=180;$('doa-pointer').style.transform='rotate(180deg)';$('doa-compass').title='';renderDoaDirection();}
function formatShare(pct){return (pct<10?pct.toFixed(1):Math.round(pct))+'%';}
function formatUptime(s){if(s<60)return s+' 秒';if(s<3600)return Math.floor(s/60)+' 分';return Math.floor(s/3600)+' 小时 '+Math.floor(s%3600/60)+' 分';}
// A slider being dragged or awaiting the board's answer is not overwritten by status pushes.
const levelBusy={volume:false,brightness:false,fan:false};

function showError(message, {startup=false}={}) { $('error').hidden=false; $('error').textContent=message; $('startup-recovery').hidden=!startup; }
function clearError() { $('error').hidden=true; $('startup-recovery').hidden=true; }

// Collapsed side panels count what arrived while hidden; expanding clears the count.
const unread={};
function bumpUnread(cardId) {
  if (!$(cardId)?.classList.contains('collapsed')) return;
  unread[cardId]=(unread[cardId]||0)+1;
  const badge=$(cardId+'-unread');
  if (badge) { badge.hidden=false; badge.textContent=unread[cardId]>99?'99+':String(unread[cardId]); }
}
function clearUnread(cardId) {
  unread[cardId]=0;
  const badge=$(cardId+'-unread'); if (badge) badge.hidden=true;
}

function shouldShowRow(source,service='') {
  if (logFilter === 'all') return true;
  if (logFilter === 'board') return source === 'board' && (!logServices || logServices.has(service));
  if (logFilter === 'simulator') return source === 'simulator';
  return true;
}

function applyLogFilter(filter=logFilter){
  logFilter=filter;
  document.querySelectorAll('[data-logfilter]').forEach(button=>button.classList.toggle('active',button.dataset.logfilter===filter));
  for(const row of $('event-list').children)if(row.dataset?.source)row.hidden=!shouldShowRow(row.dataset.source,row.dataset.service);
}
function closeBoardLogMenu(){
  $('board-log-menu').hidden=true;$('board-log-filter').setAttribute('aria-expanded','false');
}
function toggleBoardLogMenu(){
  const menu=$('board-log-menu'),button=$('board-log-filter');
  if(!menu.hidden){closeBoardLogMenu();return;}
  renderLogServiceOptions();
  const rect=button.getBoundingClientRect(),width=232,height=Math.min(340,(window.innerHeight||720)-16);
  menu.style.left=Math.max(8,Math.min(rect.right-width,(window.innerWidth||1280)-width-8))+'px';
  menu.style.top=Math.max(8,Math.min(rect.bottom+6,(window.innerHeight||720)-height-8))+'px';
  menu.style.maxHeight=height+'px';menu.hidden=false;button.setAttribute('aria-expanded','true');
}
function renderLogServiceOptions(){
  const names=Object.keys(serviceStatus.services),signature=names.join(',');
  const options=$('log-service-options');
  if(signature!==logServiceChoices){
    logServiceChoices=signature;options.replaceChildren();
    for(const name of names){
      const label=document.createElement('label'),input=document.createElement('input'),text=document.createElement('span');
      input.type='checkbox';input.id='log-service-'+name;input.value=name;
      input.setAttribute('aria-label','日志服务 '+name);text.textContent=name;
      input.onchange=()=>{
        if(!logServices)logServices=new Set();
        if(input.checked)logServices.add(name);else logServices.delete(name);
        if(!logServices.size)logServices=null;
        renderLogServiceOptions();applyLogFilter('board');
      };
      label.append(input,text);options.append(label);
    }
  }
  for(const label of options.children)label.children[0].checked=Boolean(logServices?.has(label.children[0].value));
  $('log-services-all').classList.toggle('active',!logServices);
  $('log-services-all').setAttribute('aria-pressed',String(!logServices));
  $('board-log-filter').textContent=logServices?'板端('+logServices.size+') ▾':'板端 ▾';
}

function log(event, description) {
  const entry={...event,logged_at:new Date().toISOString(),description};
  eventLog.push(entry); if(eventLog.length>300) eventLog.shift();
  const list = $('event-list');
  if (!list) return;
  if(list.querySelector('.empty')) list.replaceChildren();
  const row=document.createElement('div');
  const isSim = event.source === 'simulator';
  row.className='event-row' + (isSim ? ' simulator-row' : '');
  row.dataset.source = event.source || 'local';
  row.dataset.service = event.service || '';
  if (!shouldShowRow(row.dataset.source,row.dataset.service)) row.hidden = true;
  const stamp=document.createElement('time'); stamp.textContent=new Date(entry.logged_at).toLocaleTimeString('zh-CN',{hour12:false});
  const source=document.createElement('span');
  source.className='event-source '+(isSim?'simulator':(event.source==='board'?'board':''));
  source.textContent=event.service||sourceNames[event.source]||event.source||'本地';
  const text=document.createElement('span');text.className='event-description';text.textContent=description;
  row.append(stamp,source,text);list.prepend(row);bumpUnread('log-card');
  while(list.children.length>120) list.lastElementChild.remove();
}

function appendCaption(event) {
  const list = $('caption-list');
  if (!list) return;
  if (list.querySelector('.empty')) list.replaceChildren();
  const isInterim = event.kind === 'user_interim';
  const isUser = event.kind === 'user_interim' || event.kind === 'user_final';

  if (isUser && activeInterimRow) {
    activeAssistantRow = null;
    const textEl = activeInterimRow.querySelector('.caption-text');
    if (textEl) textEl.textContent = event.text;
    if (!isInterim) {
      activeInterimRow.classList.remove('interim');
      const roleEl = activeInterimRow.querySelector('.caption-role');
      if (roleEl) roleEl.textContent = '用户语音 (ASR Final)';
      activeInterimRow = null;
    }
    return;
  }

  // Merge streaming assistant delta tokens into the current assistant bubble
  const nowMs = Date.now();
  if (!isUser && activeAssistantRow && (nowMs - activeAssistantTs) < 8000) {
    activeAssistantTs = nowMs;
    const textEl = activeAssistantRow.querySelector('.caption-text');
    if (textEl) {
      const prev = textEl.textContent || '';
      const incomingText = event.text || '';
      textEl.textContent = incomingText.startsWith(prev) ? incomingText : (prev + incomingText);
    }
    return;
  }

  const row = document.createElement('div');
  row.className = 'caption-item ' + (isUser ? 'user' : 'assistant') + (isInterim ? ' interim' : '');
  const meta = document.createElement('div');
  meta.className = 'caption-meta';
  const role = document.createElement('span');
  role.className = 'caption-role';
  role.textContent = event.detail === 'translation_source' ? '同传 · 原文' : event.detail === 'translation' ? '同传 · 译文'
    : isUser ? (isInterim ? '用户正在说话 (ASR Interim)…' : '用户语音 (ASR Final)') : '机器人回复 (Assistant)';
  const timeEl = document.createElement('time');
  timeEl.textContent = new Date().toLocaleTimeString('zh-CN', {hour12: false});
  const badge = document.createElement('span');
  badge.className = 'caption-emotion-tag';
  badge.hidden = true;
  if (event.emotion || event.action_id) {
    badge.hidden = false;
    badge.textContent = [event.emotion, event.action_id].filter(Boolean).join(' → ');
  }
  meta.append(role, timeEl, badge);
  const body = document.createElement('div');
  body.className = 'caption-text';
  body.textContent = event.text || '';
  row.append(meta, body);
  list.prepend(row);
  bumpUnread('captions-card');
  while (list.children.length > 50) list.lastElementChild.remove();

  if (isUser) {
    activeAssistantRow = null;
    lastUserCaptionBadge = badge;
    if (isInterim) activeInterimRow = row;
  } else {
    activeInterimRow = null;
    activeAssistantRow = row;
    activeAssistantTs = nowMs;
  }
}

// ---- Board switcher: scan results, manual IP, and the password prompt ----
let boardListing={current:null,boards:[],scanned_at:null}, authHost=null;
function boardLabel(b){return [b.name, (b.model||'').replace(/^Rockchip\s+/,'')].filter(Boolean).join(' · ');}
function renderBoards(listing) {
  boardListing=listing;
  const list=$('board-list');list.replaceChildren();
  const rows=[...listing.boards];
  if(listing.current && !rows.some(b=>b.host===listing.current)) rows.unshift({host:listing.current,state:'current'});
  if(!rows.length){const p=document.createElement('p');p.className='empty';p.textContent=listing.scanned_at?'没有发现机器人，可在下方手动输入 IP':'扫描中…';list.append(p);return;}
  for(const b of rows){
    const item=document.createElement('button');item.type='button';item.className='board-item'+(b.host===listing.current?' current':'');
    const host=document.createElement('strong');host.textContent=b.host;
    const meta=document.createElement('span');meta.className='board-meta';meta.textContent=boardLabel(b)||(b.state==='current'?'当前选择（本次扫描未发现）':'');
    const badge=document.createElement('span');badge.className='board-badge '+b.state;
    badge.textContent={robot:'机器人',auth:'需要密码',current:'当前'}[b.state]||b.state;
    item.append(host,badge,meta);item.onclick=()=>selectBoard(b.host);list.append(item);
  }
}
async function loadBoards(rescan=false) {
  if(rescan){$('board-list').replaceChildren(Object.assign(document.createElement('p'),{className:'empty',textContent:'扫描局域网中…'}));}
  const getListing=async path=>{const response=await fetch(path);const data=await response.json();if(!response.ok)throw new Error(data.error||'HTTP '+response.status);return data;};
  try{
    let listing=await getListing('/api/boards');renderBoards(listing);
    if(rescan || !listing.scanned_at || Date.now()/1000-listing.scanned_at>60){$('board-rescan').disabled=true;listing=await getListing('/api/boards/scan');renderBoards(listing);}
  }catch(error){menuError('扫描失败：'+error.message);}
  finally{$('board-rescan').disabled=false;}
}
function menuError(text){$('board-menu-error').hidden=!text;$('board-menu-error').textContent=text||'';}
function toggleBoardMenu(open=$('board-menu').hidden){
  $('board-menu').hidden=!open;$('board-host-chip').setAttribute('aria-expanded',String(open));
  if(open){
    const anchor=$('board-host-chip').getBoundingClientRect?.();
    if(anchor){
      const menu=$('board-menu');
      menu.style.left=Math.max(16,Math.min(anchor.left,window.innerWidth-menu.offsetWidth-16))+'px';
      menu.style.top=(anchor.bottom+8)+'px';
    }
    menuError('');loadBoards();
  }
}
function openAuth(host, message='') {
  authHost=host;$('board-auth-target').textContent='root@'+host;
  $('board-auth-error').hidden=!message;$('board-auth-error').textContent=message;
  $('board-auth-password').value='';
  if(!$('board-auth').open) $('board-auth').showModal();
  $('board-auth-password').focus();
}
function resetBoardView() {
  onlineHost=null;void syncFallback(null);void syncBoardSlot(null);
  stopFixedLog('主板已切换，请重新开始');
  resetDoaDirection();
  for(const key of Object.keys(systemStatus)) delete systemStatus[key];
  serviceCpu={};
  serviceStatus={services:{},board_online:false,auth_required:false};
  resetCapturedLabels();
  $('action-test-result').textContent='等待选择动作';$('action-test-result').classList.remove('failed');
  $('base-test-result').textContent='';$('base-test-result').classList.remove('failed');
  for(const id of ['board-services','board-turn-phase','board-system','board-people']) $(id).textContent='-';
  $('board-system').classList.remove('warn');
  activeInterimRow=null;activeAssistantRow=null;$('caption-list').replaceChildren();
  perfTurns.clear();renderPerf();
  resetAll();
}
async function selectBoard(host, password) {
  const previous=boardListing.current;
  menuError('');$('board-host').textContent=host+' · 连接中';
  try{
    const resp=await fetch('/api/board/select',{method:'POST',headers:{'Content-Type':'application/json'},
      body:JSON.stringify(password===undefined?{host}:{host,password})});
    const data=await resp.json();
    if(resp.status===401){
      $('board-host').textContent=(previous||'主板')+' · 未切换';
      openAuth(host, password===undefined?'':'密码不对，请重新输入');
      return;
    }
    if(!resp.ok) throw new Error(data.error||resp.status);
    if($('board-auth').open) $('board-auth').close();
    toggleBoardMenu(false);
    if(data.board) boardListing=data.board;
    if(host!==previous){resetBoardView();log({type:'board_switch',source:'bridge'},'已切换到主板 '+host+(data.board_online?'':'（暂未连通，持续重试）'));}
    updateBoardStatusUI(data);
  }catch(error){
    $('board-host').textContent=(previous||'主板')+' · 未切换';menuError('无法切换：'+error.message);
  }
}

// ---- Performance: per-turn latency from voiced's own log lines (see board_bridge._turn_metrics) ----
const perfTurns=new Map();
const PERF_COLUMNS=[['e2e_ms','首词'],['server_first_ms','服务端'],['intent_ms','意图'],['doa_ms','DOA']];
function quantile(values,q){const v=[...values].sort((a,b)=>a-b);if(!v.length)return null;const i=(v.length-1)*q,lo=Math.floor(i);return v[lo]+(v[Math.ceil(i)]-v[lo])*(i-lo);}
function fmtMs(v){return v==null?'-':(Math.round(v*100)/100)+' ms';}
// Keep time and the four metrics compact in the side panel.
const tightMs=v=>fmtMs(v).replace(' ','');
function perfValidity(metrics) {
  const first=metrics.e2e_ms,server=metrics.server_first_ms;
  if(!Number.isFinite(first)||!Number.isFinite(server)) return 'pending';
  return first<server?'invalid':'valid';
}
function renderPerf() {
  const turns=[...perfTurns.values()];
  const validTurns=turns.filter(t=>perfValidity(t.metrics)==='valid');
  const summary=$('perf-summary');summary.replaceChildren();
  for(const [key,label] of PERF_COLUMNS){
    const vals=validTurns.map(t=>t.metrics[key]).filter(v=>typeof v==='number');
    const cell=document.createElement('div');cell.className='perf-stat';
    cell.title='仅统计首词与服务端耗时齐全，且首词 ≥ 服务端耗时的有效轮次';
    const name=document.createElement('span');name.textContent=label+' 中位';
    const value=document.createElement('strong');value.textContent=fmtMs(quantile(vals,0.5));
    const sub=document.createElement('small');sub.textContent='P90 '+tightMs(quantile(vals,0.9));
    const count=document.createElement('small');count.textContent=vals.length+' 轮';
    cell.append(name,value,sub,count);summary.append(cell);
  }
  const rows=$('perf-rows');rows.replaceChildren();
  if(!turns.length){rows.innerHTML='<tr><td colspan="5" class="empty">等待对话…</td></tr>';return;}
  for(const t of turns.slice(-60).reverse()){
    const tr=document.createElement('tr');
    const cells=[t.time,...PERF_COLUMNS.map(([k])=>tightMs(t.metrics[k]))];
    for(const c of cells){const td=document.createElement('td');td.textContent=c;tr.append(td);}
    // First-response latency comes directly from voiced's e2e_ms log.
    if(t.woken){const tag=document.createElement('span');tag.className='perf-woken';tag.textContent='唤醒';tr.children[0].append(document.createTextNode(' '),tag);
      tr.children[0].title='唤醒后的第一句：休眠时缓存的语音需先补发，首词可能包含这段等待';}
    if(t.note&&t.metrics.e2e_ms==null){tr.children[1].title='未测到：'+t.note;tr.children[1].className='unmeasured';}
    if(t.metrics.doa_ms==null) tr.children[4].title='未测到同轮说话开始通知或 DOA 方向';
    const validity=perfValidity(t.metrics);
    if(validity!=='valid') {
      tr.className='perf-'+validity;
      const reason=validity==='invalid'?`首词 ${tightMs(t.metrics.e2e_ms)} < 服务端 ${tightMs(t.metrics.server_first_ms)}，整轮作废，不计入任何统计`:'首词或服务端耗时未到齐，暂不计入统计';
      tr.title=reason;
      const tag=document.createElement('span');tag.className='perf-validity';
      tag.textContent=validity==='invalid'?'无效':'待校验';
      tag.title=reason;tr.children[0].append(document.createTextNode(' '),tag);
    }
    rows.append(tr);
  }
}
function recordMetric(event) {
  const prev=perfTurns.get(event.turn_id);
  perfTurns.set(event.turn_id,{time:prev?.time||new Date().toLocaleTimeString('zh-CN',{hour12:false}),metrics:{...(prev?.metrics||{}),...event.metrics},note:event.note||'',woken:Boolean(event.woken)});
  while(perfTurns.size>200) perfTurns.delete(perfTurns.keys().next().value);
  if(!prev) bumpUnread('perf-card');
  renderPerf();
}

function renderBoardServices() {
  const st=serviceStatus;
  renderActionTestControls();
  renderLogServiceOptions();
  if (st.services && $('board-services')) {
    const names = Object.keys(st.services);
    const stateLabels = {active:'运行中',inactive:'已停止',failed:'故障','not-found':'未安装',masked:'已屏蔽',
      activating:'启动中',deactivating:'停止中',reloading:'重载中',unknown:'未知',error:'加载失败','bad-setting':'配置错误'};
    if (st.service_cpu) serviceCpu = st.service_cpu;
    const line = n => st.services[n] !== 'active' ? (stateLabels[st.services[n]] || st.services[n])
      : typeof serviceCpu[n] === 'number' ? formatShare(serviceCpu[n]) : '✓';
    $('board-services').replaceChildren(...(Object.keys(st.services).length ? names.map(n => {
      const cell = document.createElement('div'), name = document.createElement('span'), value = document.createElement('b');
      cell.className='service-row';name.textContent=n+' ';name.className='service-name';
      value.textContent=line(n);value.className='service-state';
      cell.classList.toggle('down', ['inactive','failed','error','bad-setting'].includes(st.services[n]));
      cell.classList.toggle('pending', ['activating','deactivating','reloading'].includes(st.services[n]));
      cell.classList.toggle('unavailable', ['not-found','masked','unknown'].includes(st.services[n]));
      cell.title = n + '.service · ' + (stateLabels[st.services[n]] || st.services[n]);
      cell.append(name,value);
      const busy=serviceBusy.has(boardListing.current+':'+n);
      for(const cmd of ['stop','restart']){
        const button=document.createElement('button');button.type='button';button.className='service-control';
        button.textContent=cmd;button.setAttribute('aria-label',cmd+' '+n);
        button.title=(cmd==='stop'?'停止 ':'重启 ')+n+(cmd==='restart'&&n==='visiond'?'（停止后等待 6 秒再启动）':'');
        button.disabled=!st.board_online||st.auth_required||busy
          ||!['active','inactive','failed'].includes(st.services[n])||(cmd==='stop'&&st.services[n]==='inactive');
        button.onclick=()=>controlService(n,cmd);cell.append(button);
      }
      return cell;
    }) : [document.createTextNode('-')]));
    $('board-services').title = names.map(n => n + ': ' + (stateLabels[st.services[n]] || st.services[n])
      + (st.services[n] === 'active' && typeof serviceCpu[n] === 'number' ? '，CPU ' + formatShare(serviceCpu[n]) : '')).join('\n')
      + '\nCPU 是占全部 8 个核的比例，和「系统」里的 CPU 同一单位，取最近几秒';
  }
}
function renderActionTestControls(){
  const ready=Boolean(boardListing.current&&serviceStatus.board_online&&!serviceStatus.auth_required);
  $('action-test-select').disabled=actionTestBusy||!ready;
  $('action-test-select').title=actionTestBusy?'正在发送动作':ready?'选择后立即执行':'请先连接主板';
  if(!actionTestBusy&&$('action-test-result').textContent==='等待主板连接'&&ready)$('action-test-result').textContent='等待选择动作';
  for(const id of ['angle','speed','direction','send'])$('base-test-'+id).disabled=baseTestBusy||!ready;
  $('base-test-send').textContent=baseTestBusy?'发送中…':'发送';
}
function buildActionTests(){
  const select=$('action-test-select'),placeholder=document.createElement('option');
  placeholder.value='';placeholder.textContent='选择动作…';select.replaceChildren(placeholder);
  for(const action of engine.actions){
    const option=document.createElement('option'),meta=capturedAction(action.action);
    option.value=action.action;option.textContent=(meta?.name?meta.name+' · ':'')+action.action;select.append(option);
  }
  select.value='';select.onchange=testBoardAction;renderActionTestControls();
}
async function testBoardAction(){
  const select=$('action-test-select'),label=select.value,host=boardListing.current;
  if(actionTestBusy||!host||!serviceStatus.board_online||serviceStatus.auth_required
    ||!engine.actions.some(action=>action.action===label))return;
  const result=$('action-test-result');actionTestBusy=true;renderActionTestControls();
  result.classList.remove('failed');result.textContent='正在发送：robotctl robot action '+label;
  try{
    const data=await callBoardControl({cmd:'action',label,board_ip:host});
    if(host!==boardListing.current)return;
    result.classList.toggle('failed',!data.ok);
    result.textContent=[data.ok?'动作命令已提交':data.error||'发送失败',data.command||'robotctl robot action '+label,
      data.stdout,data.stderr].filter(Boolean).join('\n');
    log({type:'action_test',source:'local',board_ip:host,label,ok:data.ok},'舵机测试 · '+label+' · '+(data.ok?'已提交':'失败'));
  }finally{
    actionTestBusy=false;select.value='';renderActionTestControls();
  }
}
function buildSimulations(){
  const actions=$('simulation-action-select'),emotions=$('simulation-emotion-select');
  const placeholder=text=>{const option=document.createElement('option');option.value='';option.textContent=text;return option;};
  actions.replaceChildren(placeholder('选择动作…'));emotions.replaceChildren(placeholder('选择表情…'));
  const actionLabel=item=>engine.actions.find(action=>action.action_id===item.protocol_id)?.action;
  for(const item of catalog.actions){
    const option=document.createElement('option');option.value=item.id;
    option.textContent=item.name+' · '+actionLabel(item);actions.append(option);
  }
  const faces=[...catalog.expressions,...catalog.states];
  const emotionLabel=item=>actionLabel(catalog.actions.find(action=>action.screen_id===item.id)||{})
    ||({D01:'idle',D02:'awake'})[item.id]||item.id;
  for(const item of faces){
    const option=document.createElement('option');option.value=item.id;
    option.textContent=item.name+' · '+emotionLabel(item);emotions.append(option);
  }
  const linked=$('simulation-linked');linked.checked=false;
  actions.value='';emotions.value='';
  const simulateAction=item=>{
    clearError();dropQueue('本地动作模拟');engine.stop();clearCapturedAction();poseSource='local';
    const label=actionLabel(item);observeAction({label,action_id:item.id,service:'本地动作模拟'});
    $('live-action-label').title='本地动作模拟 · '+label;
    $('simulation-result').textContent='动作模拟：'+item.name+' · '+label;
    log({type:'action_preview',source:'local',simulated:true,action_id:item.id},'本地动作模拟 · '+item.name+' · '+label);
  };
  const simulateEmotion=item=>{
    clearError();latestEmotionLabel=null;
    const label=emotionLabel(item);observeEmotion({label,service:'本地情绪模拟'},item);
    $('live-emotion').textContent=item.name+' · '+label;$('live-emotion').title='本地情绪模拟 · '+label;
    $('simulation-result').textContent='情绪模拟：'+item.name+' · '+label;
    log({type:'emotion_preview',source:'local',simulated:true,expression_id:item.id},'本地情绪模拟 · '+item.name+' · '+label);
  };
  actions.onchange=()=>{
    const item=catalog.actions.find(action=>action.id===actions.value);
    actions.value='';if(!item)return;
    simulateAction(item);
    if(linked.checked){
      const face=faces.find(face=>face.id===item.screen_id);
      if(face)simulateEmotion(face);
      $('simulation-result').textContent='联动模拟：'+item.name+' · '+actionLabel(item);
    }
  };
  emotions.onchange=()=>{
    const item=faces.find(face=>face.id===emotions.value);
    emotions.value='';if(!item)return;
    simulateEmotion(item);
    if(linked.checked){
      const action=catalog.actions.find(action=>action.screen_id===item.id);
      if(action){
        simulateAction(action);
        $('simulation-result').textContent='联动模拟：'+item.name+' · '+emotionLabel(item);
      }else{
        dropQueue('此表情无对应动作');engine.stop();clearCapturedAction();
        $('simulation-result').textContent='情绪模拟：'+item.name+' · '+emotionLabel(item)+'（无对应动作）';
      }
    }
  };
}
async function testBoardBase(event){
  event.preventDefault();
  const host=boardListing.current,result=$('base-test-result');
  if(baseTestBusy||!host||!serviceStatus.board_online||serviceStatus.auth_required)return;
  const angleText=$('base-test-angle').value.trim(),speedText=$('base-test-speed').value.trim();
  const angle=Number(angleText),speed=Number(speedText),direction=$('base-test-direction').value;
  let error='';
  if(!angleText||!Number.isFinite(angle)||angle<0||angle>360)error='角度必须为 0～360 之间的数值';
  else if(!speedText||!Number.isInteger(speed)||speed<0||speed>300)error='速度必须为 0～300 之间的整数';
  else if(!['0','1'].includes(direction))error='方向必须为 0 或 1';
  if(error){result.classList.add('failed');result.textContent=error;return;}
  const command='robotctl robot base-rotate '+angle+' --speed '+speed+(direction==='1'?' --reverse':'');
  baseTestBusy=true;renderActionTestControls();result.classList.remove('failed');result.textContent='正在发送：'+command;
  try{
    const data=await callBoardControl({cmd:'base_rotate',angle,speed,direction:Number(direction),board_ip:host});
    if(host!==boardListing.current)return;
    if(data.ok){
      // robotd sends an integer absolute position to the MCU, not a relative turn.
      heading.setDirectedTarget(Math.trunc(angle),Number(direction));
      $('doa').value=doaDegrees(heading.target);
      $('base-target').textContent='目标 '+doaDegrees(heading.target)+'°';
    }
    result.classList.toggle('failed',!data.ok);
    result.textContent=[data.ok?'基座命令已提交':data.error||'发送失败',data.command||command,data.stdout,data.stderr].filter(Boolean).join('\n');
    log({type:'base_test',source:'local',board_ip:host,angle,speed,direction:Number(direction),ok:data.ok},
      '基座测试 · '+angle+'° · 速度 '+speed+' · '+(direction==='1'?'reverse':'forward')+' · '+(data.ok?'已提交':'失败'));
  }finally{
    baseTestBusy=false;renderActionTestControls();
  }
}
async function controlService(service,cmd){
  const host=boardListing.current,key=host+':'+service;
  if(serviceBusy.has(key)||!serviceStatus.board_online||serviceStatus.auth_required
    ||!['active','inactive','failed'].includes(serviceStatus.services[service]))return;
  serviceBusy.add(key);renderBoardServices();
  try{
    const data=await callBoardControl({cmd,service,board_ip:host});
    if(boardListing.current!==host)return;
    if(data.ok){clearError();log({type:'service_control',source:'local'},service+' · '+cmd+' 成功');}
    else showError(service+' · '+cmd+' 失败：'+(data.error||'板端操作失败'));
  }finally{serviceBusy.delete(key);renderBoardServices();}
}
let onlineHost=null,headingSyncId=0,fallbackRevision=0;
let slotRevision=0;
async function syncBoardSlot(host){
  const revision=++slotRevision,badge=$('board-slot');
  badge.textContent=host?'槽位 …':'槽位 —';
  badge.title='';
  if(!host)return;
  let data;
  try{
    const response=await fetch('/api/board/slot');
    if(response.ok)data=await response.json();
  }catch{ /* Slot detection must not interrupt the rest of the status bar. */ }
  if(revision!==slotRevision||host!==onlineHost||host!==boardListing.current)return;
  const current=data?.board_ip===host?data:null;
  badge.textContent='槽位 '+(current?.slot||'未知');
  badge.title=current?.partlabel?'当前根分区：'+current.partlabel:'无法读取当前根分区标签';
}
function displayFallback(enabled,status,busy=true){
  const toggle=$('board-fallback');
  toggle.checked=enabled===true;
  toggle.disabled=busy;
  $('fallback-status').textContent=status;
}
async function syncFallback(host){
  const revision=++fallbackRevision;
  displayFallback(null,host?'读取中':'离线');
  if(!host)return;
  try{
    const response=await fetch('/api/board/fallback');
    const data=await response.json();
    if(revision!==fallbackRevision)return;
    if(response.ok&&data.board_ip===host&&typeof data.enabled==='boolean'){
      displayFallback(data.enabled,data.enabled?'已开':'已关',false);
      return data.enabled;
    }
  }catch{ /* Never assume that an unreadable board is in normal mode. */ }
  if(revision===fallbackRevision)displayFallback(null,'未知');
}
async function changeFallback(){
  const toggle=$('board-fallback'),host=onlineHost,enabled=toggle.checked;
  if(toggle.disabled||!host||host!==boardListing.current)return;
  const revision=++fallbackRevision,previousHeading=heading.revision;
  displayFallback(enabled,'设置中');
  const result=await callBoardControl({cmd:'fallback',enabled,board_ip:host});
  if(revision!==fallbackRevision||host!==boardListing.current)return;
  if(!result.ok)showError(result.error||'展会模式设置失败');
  const confirmed=await syncFallback(host);
  if(!result.ok||confirmed===undefined||host!==onlineHost||host!==boardListing.current)return;
  if(confirmed!==enabled)return showError('展会模式未生效，已显示主板实际状态');
  // The board recenters on either transition. Preserve newer live or manual targets.
  if(heading.revision===previousHeading)setBoardDirection(180,'fallback');
}

async function syncBoardHeading(host) {
  const id=++headingSyncId, revision=heading.revision;
  const valid=()=>id===headingSyncId&&onlineHost===host&&boardListing.current===host
    &&serviceStatus.board_online&&heading.revision===revision;
  try {
    for(let attempt=0;attempt<8&&valid();attempt++){
      const response=await fetch('/api/board/heading');
      if(!response.ok)return;
      const data=await response.json(),angle=data.angle_deg;
      if(!valid()||data.board_ip!==host||!Number.isFinite(angle)||angle<0||angle>360)return;
      if(data.source!=='base'&&data.source!=='doa')return;
      // Set the initial pose directly. A real encoder position is not a sound observation.
      heading.current=heading.target=angle;
      $('doa').value=angle;
      const label=(data.source==='base'?'基座实测 ':'最近 DOA 估算 ')+Math.round(angle)+'°';
      $('base-target').textContent=label;
      if(data.source==='doa'){
        latestDoaSource=angle;
        observeDoa(angle,'board',angle);
      }
      if(!data.moving||attempt===7){
        log({type:'heading_sync',source:'board'},'已同步模拟朝向 · '+label);
        return;
      }
      await new Promise(resolve=>setTimeout(resolve,500));
    }
  }catch{ /* Live events remain available when the snapshot cannot be read. */ }
}
function updateBoardStatusUI(st) {
  if(fixedLogAbort&&((st.board_ip&&st.board_ip!==boardListing.current)||st.board_online===false||st.auth_required))stopFixedLog('主板连接已变化，请重新开始');
  if(st.board_ip&&boardListing.current&&st.board_ip!==boardListing.current){latestDoaSource=null;$('base-angle').textContent='—';}
  if(st.board_online===false&&['board','fallback'].includes(latestDoa?.source))disconnectDoa();
  for(const key of ['services','board_online','auth_required'])if(key in st)serviceStatus[key]=st[key];
  if(st.board_online===true&&!st.auth_required)serviceStatus.auth_required=false;
  if(st.service_cpu)serviceCpu=st.service_cpu;
  if(st.board_ip)boardListing.current=st.board_ip;
  const host=serviceStatus.board_online&&!serviceStatus.auth_required?boardListing.current:null;
  if(host!==onlineHost){
    onlineHost=host;
    void syncBoardSlot(host);
    void syncFallback(host);
    if(host)void syncBoardHeading(host);
  }else if(host&&typeof st.uptime_s==='number'&&st.uptime_s<systemStatus.uptime_s-5){
    void syncBoardSlot(host);
  }
  renderBoardServices();
  if (st.auth_required && st.board_ip) { $('board-host').textContent = st.board_ip + ' · 需要密码'; openAuth(st.board_ip); return; }
  if ('board_online' in st && $('board-host')) {
    const ip = st.board_ip || '主板';
    $('board-host').textContent = ip + (st.board_online ? ' · 在线' : ' · 离线');
    $('board-host-chip')?.classList.toggle('online', Boolean(st.board_online));
  }
  if (st.board_online === false && $('board-turn-phase')) $('board-turn-phase').textContent = '离线';
  if ('voice_active' in st && $('board-toggle-btn')) {
    boardVoiceActive = Boolean(st.voice_active);
    $('board-toggle-btn').textContent = boardVoiceActive ? '停止语音' : '启动语音';
    $('board-toggle-btn').classList.toggle('danger', boardVoiceActive);
  }
  if (st.turn_phase && $('board-turn-phase')) $('board-turn-phase').textContent = st.turn_phase;
  if ('board_online' in st) for (const key of ['volume', 'brightness', 'fan']) $('board-' + key).disabled = !st.board_online;
  if (typeof st.volume_raw === 'number') $('board-volume').title = '功放衰减 ' + (st.volume_raw / 8).toFixed(1) + ' dB（原始值 ' + st.volume_raw + '）';
  for (const key of ['volume', 'brightness', 'fan']) {
    const value = st[key + '_pct'];
    if (typeof value !== 'number' || levelBusy[key]) continue;
    $('board-' + key).value = value; $('board-' + key).disabled = false;
    $('board-' + key + '-value').textContent = value + '%';
  }
  for (const key of ['cpu_temp_c', 'cpu_pct', 'mem_pct', 'npu_pct', 'cpu_mhz', 'cpu_mhz_full', 'load_1m', 'uptime_s']) if (typeof st[key] === 'number') systemStatus[key] = st[key];
  if ($('board-system') && Object.keys(systemStatus).length) {
    const s = systemStatus, parts = [];
    if ('cpu_temp_c' in s) parts.push(Math.round(s.cpu_temp_c) + '°C');
    // Busy share of all eight cores; boards that only report the load average still show that.
    if ('cpu_pct' in s) parts.push('CPU ' + s.cpu_pct + '%');
    else if ('load_1m' in s) parts.push('负载 ' + s.load_1m.toFixed(1));
    if ('mem_pct' in s) parts.push('MEM ' + s.mem_pct + '%');
    if ('npu_pct' in s) parts.push('NPU ' + s.npu_pct + '%');
    const throttled = s.cpu_mhz < s.cpu_mhz_full;
    if (throttled) parts.push('降频 ' + s.cpu_mhz + ' MHz');
    if ('uptime_s' in s) parts.push('开机 ' + formatUptime(s.uptime_s));
    // Hot, busy, or booted in the last three minutes (these boards have been resetting on their own).
    const hot = s.cpu_temp_c >= 80, busy = s.cpu_pct >= 90, tight = s.mem_pct >= 90, fresh = s.uptime_s < 180;
    $('board-system').textContent = parts.join(' · ') || '-';
    $('board-system').classList.toggle('warn', hot || busy || tight || fresh || throttled);
    $('board-system').title = (hot ? 'CPU 温度偏高。' : '') + (busy ? 'CPU 占用偏高。' : '') + (tight ? '内存快用完了。' : '') + (throttled ? 'CPU 被过热降频到 ' + s.cpu_mhz + ' MHz（满频 ' + s.cpu_mhz_full + ' MHz），这时的 CPU % 是相对降频后的速度。' : '') + (fresh ? '板子刚重启过（开机不到 3 分钟）。' : '')
      + '温度取各温区最高值；CPU 为 8 个核合计的忙碌比例，取最近几秒；内存不含可回收的缓存；NPU 为各核负载的平均，读的是一瞬间'
      + ('load_1m' in s ? '；1 分钟平均负载 ' + s.load_1m.toFixed(2) + '（8 核满载为 8）' : '') + '。';
  }
  if ('people' in st && $('board-people')) $('board-people').textContent = st.people + ' 人';
}

function motionEvent(event) {
  if(poseSource==='board' && (event.type==='pose_started'||event.type==='pose_completed')) return;
  const meta=catalog.actions.find(x=>x.protocol_id===event.actionId);
  const stage=event.stageIndex===0?'中位初始化':meta?.stages[event.stageIndex-1]?.name;
  const suffix=event.type==='stage_started'||event.type==='simulated_arrival'||event.type==='stage_completed' ? stage : meta?.name;
  log(event,[eventNames[event.type]||event.type,suffix].filter(Boolean).join(' · '));
  if(event.type==='action_completed' && faceOwner==='action') idleFace();
  if(performing?.action && !performing.motionDone && event.actionId===performing.action.protocol_id
     && ['action_completed','interrupted','stopped'].includes(event.type)){
    if(event.type==='action_completed'&&latestActionCapture?.performance===performing)clearCapturedAction();
    performing.motionDone=true;settlePerformance();
  }
  uiStageKey='';
}

function findFace(id) { return [...catalog.expressions,...catalog.states].find(item=>item.id===id); }
function idleFace() { const idle=findFace('D01');if(idle) playFace(idle,'loop','idle'); }
// `onPass` fires once the clip has played through the first time (a loop clip included), after the
// screen has moved on to whatever follows it on its own.
function playFace(item, mode='full', owner='manual', onPass=null) {
  if(!item) throw new Error('找不到表情资源');
  if(latestEmotionLabel!==null&&owner!=='latest')return;
  faceOwner=owner; const generation=++faceGeneration;
  const isLoop=mode==='loop';video.loop=isLoop&&!onPass;video.onended=null;
  $('face-name').textContent=item.id+' · '+item.name;
  $('face-mode').textContent=isLoop?'循环':'完整';
  video.src=isLoop?(item.loop||item.full):item.full;video.load();
  video.playbackRate=Number($('speed').value);
  const tryPlay=()=>{
    if(document.hidden){resumeOnVisible=true;return;}
    resumeOnVisible=false;
    return video.play().then(()=>{if(generation===faceGeneration)$('face-resume').hidden=true;}).catch(error=>{
    if(generation!==faceGeneration || error.name==='AbortError') return;
    $('face-resume').hidden=false;
    if(error.name!=='NotAllowedError') showError('表情播放失败：'+item.name+'。请检查素材路径。');
    });
  };
  tryPlay();
  // Full expression transitions to its supplied loop; `once` (the board's mediad) returns to idle.
  // Actions release it to idle on completion.
  const passed=()=>{ if(onPass) onPass(); };
  if(mode==='once') video.onended=()=>{ if(generation===faceGeneration){ if(owner==='latest')defaultEmotion();else idleFace(); passed(); } };
  else if(isLoop && onPass) video.onended=()=>{
    if(generation!==faceGeneration) return;
    video.onended=null; video.loop=true; video.play().catch(()=>{}); passed();
  };
  else if(!isLoop) video.onended=()=>{
    if(generation!==faceGeneration) return;
    if(item.loop) playFace(item,'loop',owner); else video.onended=null;
    passed();
  };
  log({type:'screen_changed',source:'simulator',simulated:true,expression_id:item.id,mode},'屏幕 · '+item.id+' '+item.name+' / '+(isLoop?'循环保持':mode==='once'?'播放一次后回待机':'完整播放'));
}

// Signalled performances (an action, or an expression that plays through) run one at a time: the app
// side sends them faster than they play, so a new one waits for the current face and motion to finish
// instead of cutting them short. Holding screens (states, loop faces with no motion) don't queue: the
// latest one is put up once the queue has drained.
const QUEUE_MAX=6, FACE_GRACE_S=20;
let performing=null, performQueue=[], heldScreen=null;

function toPerformance(event) {
  if(event.type==='action'){
    const action=catalog.actions.find(x=>x.id===event.action_id);
    if(!action)throw new Error('未知动作 '+event.action_id);
    return {key:'A:'+action.id, label:action.id+' '+action.name, face:findFace(action.screen_id), mode:'full', action,
            idleAfter:true, live:(event.emotion?event.emotion+' → ':'')+action.id+' '+action.name};
  }
  const face=findFace(event.expression_id);
  if(!face)throw new Error('未知表情');
  const mode=event.mode||'full', action=event.action_id&&catalog.actions.find(x=>x.id===event.action_id)||null;
  // Paired body motion (Fnn ↔ Ann) on the virtual robot only; the face keeps the event's mode.
  return {key:'E:'+face.id+':'+mode+':'+(action?.id||''), label:face.id+' '+face.name+(action?' + '+action.id:''),
          face, mode, action, live:face.name+(event.emotion?' · '+event.emotion:'')};
}
function renderQueue() {
  $('live-queue').textContent=performing?(latestEmotionLabel!==null?'动作预览中 ':'播放中 ')+performing.label+(performQueue.length?' · 排队 '+performQueue.length:'')
    :heldScreen?'待显示 '+heldScreen.face.id:'队列空';
}
function sequenceLog(text){log({type:'sequence',source:'simulator',simulated:true},'队列 · '+text);}
function enqueue(p) {
  if(!performing){runPerformance(p);return;}
  const last=performQueue.at(-1)||performing;
  if(last.key===p.key){sequenceLog(p.label+' 与'+(last===performing?'正在播放的':'队尾')+'相同，合并');return;}
  if(performQueue.length>=QUEUE_MAX)sequenceLog('已满，丢弃最早排队的 '+performQueue.shift().label);
  performQueue.push(p);sequenceLog(p.label+' 排在第 '+performQueue.length+' 位，等 '+performing.label+' 播完');
  renderQueue();
}
function runPerformance(p) {
  if(latestEmotionLabel!==null){p.face=null;p.idleAfter=false;}
  performing=p;p.faceDone=!p.face;p.motionDone=!p.action;p.waited=0;
  if(p.face)playFace(p.face,p.mode,'perform',()=>{if(performing===p){p.faceDone=true;settlePerformance();}});
  if(p.action){currentAction=p.action;engine.start(p.action.protocol_id);uiStageKey='';renderStages();}
  renderQueue();
  settlePerformance();
}
function settlePerformance() { if(performing?.faceDone && performing.motionDone) finishPerformance(); }
function finishPerformance() {
  const done=performing;performing=null;
  const next=performQueue.shift();
  if(next){runPerformance(next);return;}
  if(heldScreen){const held=heldScreen;heldScreen=null;showHeld(held);}
  // An action's own face goes back to idle with the motion, as before; an expression keeps its loop.
  else if(done.idleAfter && faceOwner==='perform')idleFace();
  renderQueue();
}
function holdScreen(face, live) {
  if(!performing){showHeld({face,live});return;}
  if(heldScreen&&heldScreen.face.id!==face.id)sequenceLog('待显示画面 '+heldScreen.face.id+' 换成 '+face.id);
  else if(!heldScreen)sequenceLog(face.id+' '+face.name+' 等队列播完再显示');
  heldScreen={face,live};renderQueue();
}
function showHeld(held){playFace(held.face,'loop','signal');}
function dropQueue(reason) {
  const dropped=(performing?1:0)+performQueue.length;
  performing=null;performQueue=[];heldScreen=null;renderQueue();
  if(dropped)sequenceLog(reason+'，清空 '+dropped+' 个');
}

function startAction(item) {
  if(!item) return;
  dropQueue('手动播放');clearError();currentAction=item;
  playFace(findFace(item.screen_id),'full','action');
  engine.start(item.protocol_id);uiStageKey='';renderStages();
}
function stopAll(reason='停止预览') {
  dropQueue(reason);engine.stop();heading.stop();video.pause();resumeOnVisible=false;video.onended=null;++faceGeneration;faceOwner='stopped';
  $('doa').value=doaDegrees(heading.target);$('base-target').textContent='目标 '+doaDegrees(heading.target)+'°';
  log({type:'preview_stopped',source:'local',simulated:true},reason);
}
function resetAll() {view?.resetCamera('front');dropQueue('归中');engine.reset();heading.setTarget(180);$('doa').value=180;$('base-target').textContent='目标 180°';idleFace();clearError();}

function renderLibrary() {
  const query=$('search').value.toLowerCase().trim();
  const items=catalog[kind].filter(item=>(item.id+' '+item.name+' '+(item.family||'')).toLowerCase().includes(query));
  $('library-list').replaceChildren();
  for(const item of items){
    const button=document.createElement('button');button.className='library-item'+(selected?.id===item.id?' selected':'');button.setAttribute('aria-label',item.id+' '+item.name);button.setAttribute('aria-pressed',String(selected?.id===item.id));
    const id=document.createElement('span');id.className='id';id.textContent=item.id;
    const name=document.createElement('span');name.className='name';name.textContent=item.name;button.append(id,name);
    button.onclick=()=>selectItem(item);$('library-list').append(button);
  }
  if(!items.length){const empty=document.createElement('p');empty.className='empty';empty.textContent='没有匹配项';$('library-list').append(empty);}
}
function selectItem(item) {
  selected=item;renderLibrary();
  $('selection-id').textContent=item.id;$('selection-name').textContent=item.name;
  $('selection-description').textContent=item.description||'';
  const action=kind==='actions';$('face-buttons').hidden=action;$('action-note').hidden=!action;
  $('play').replaceChildren(document.createTextNode(action?'▶  播放动作':'▶  播放表情'));
  $('face-full').textContent=kind==='states'?'播放状态':'完整播放';
  if(engine.status!=='running' && engine.status!=='paused') renderStages();
}
function renderStages() {
  const running=engine.mode==='action' && ['running','paused'].includes(engine.status);
  const action=running?currentAction:(kind==='actions'?selected:currentAction);
  const key=action?.id+':'+engine.stageIndex+':'+engine.status+':'+running;
  if(uiStageKey===key) return;uiStageKey=key;$('stage-track').replaceChildren();
  if(!action)return;
  ['中位初始化',...action.stages.map(s=>s.name)].forEach((name,index)=>{
    const item=document.createElement('div');item.className='stage-step';
    if(engine.mode==='action' && currentAction?.id===action.id){
      if(index===engine.stageIndex && ['running','paused'].includes(engine.status))item.classList.add('active');
      if(index<engine.stageIndex||engine.status==='completed')item.classList.add('done');
    }
    item.textContent=(index===0?'○':String(index).padStart(2,'0'))+' '+name;item.title=name;$('stage-track').append(item);
  });
}

const directionLabels={head_pitch_down:['仰头 −30°','低头 +12°'],head_roll:['右歪 −10°','左歪 +10°'],head_yaw:['右转 −60°','左转 +60°'],arm_r_out:['内收 −6°','外张 +35°'],arm_l_out:['内收 −6°','外张 +35°'],arm_r_forward:['后摆 −20°','前抬 +180°'],arm_l_forward:['后摆 −20°','前抬 +180°']};
function buildJoints() {
  const liveGrid = $('live-joints-grid');
  for(const axis of AXES){
    const row=document.createElement('div');row.className='joint';
    const heading=document.createElement('div');heading.className='joint-heading';
    const label=document.createElement('label');label.htmlFor='joint-'+axis.key;label.textContent=axis.label;
    const value=document.createElement('span');value.className='joint-value';value.id='value-'+axis.key;value.textContent='0° → 0°';heading.append(label,value);
    const slider=document.createElement('input');slider.type='range';slider.min=axis.min;slider.max=axis.max;slider.step=1;slider.value=0;slider.id='joint-'+axis.key;
    slider.oninput=()=>{dropQueue('手动调关节');poseSource='local';engine.setPose({[axis.key]:Number(slider.value)});if(faceOwner==='action')idleFace();};
    const labels=document.createElement('div');labels.className='range-labels';for(const text of directionLabels[axis.key]){const span=document.createElement('span');span.textContent=text;labels.append(span);}
    row.append(heading,slider,labels);$('joint-controls').append(row);

    if (liveGrid) {
      const cell = document.createElement('div');
      cell.className = 'telemetry-cell';
      cell.id = 'tcell-' + axis.key;
      const tName = document.createElement('span');
      tName.className = 't-name';
      tName.textContent = axis.label;
      const tVal = document.createElement('span');
      tVal.className = 't-val';
      tVal.id = 'tval-' + axis.key;
      tVal.textContent = '0°';
      cell.append(tName, tVal);
      liveGrid.append(cell);
    }
  }
}
function updateUI() {
  const snap=engine.snapshot();
  const phase={idle:'准备就绪',moving:'运动中',holding:'到位后停留',completed:'模拟执行完成',stopped:'已停止'};
  $('playback-title').textContent=snap.paused?'已暂停':phase[snap.phase]||snap.phase;
  const meta=catalog.actions.find(x=>x.protocol_id===snap.actionId);
  const detail=meta?(snap.stageIndex===0?'中位初始化':meta.stages[snap.stageIndex-1]?.name):snap.mode==='manual'?'手动关节目标':snap.mode==='reset'?'七轴归中':'等待板端触发动作';
  $('playback-detail').textContent=(meta?meta.id+' '+meta.name+' · ':'')+detail+(snap.phase==='holding'?' · 剩余 '+snap.holdRemaining.toFixed(2)+' s':'');
  $('elapsed').textContent=snap.elapsed.toFixed(1)+' s';$('phase-dot').classList.toggle('running',snap.status==='running');
  $('elapsed').classList.toggle('quiet',snap.status!=='running');$('playback-detail').classList.toggle('quiet',snap.status!=='running'&&!snap.paused);
  $('live-queue').classList.toggle('quiet',$('live-queue').textContent==='队列空');
  $('base-target').classList.toggle('quiet',Math.round(heading.current-heading.target)===0);
  $('pause').disabled=!['running','paused'].includes(snap.status);$('pause').textContent=snap.paused?'继续':'暂停';
  $('base-angle').textContent=latestDoaSource===null?'—':Math.round(latestDoaSource)+'°';
  for(const axis of AXES){
    const cur = snap.pose[axis.key].toFixed(0);
    const tgt = snap.target[axis.key].toFixed(0);
    $('value-'+axis.key).textContent=cur+'° → '+tgt+'°';
    const slider=$('joint-'+axis.key);if(document.activeElement!==slider)slider.value=snap.target[axis.key];
    const tVal = $('tval-' + axis.key);
    const tCell = $('tcell-' + axis.key);
    if (tVal) tVal.textContent = cur === tgt ? cur + '°' : cur + '° → ' + tgt + '°';
    if (tCell) tCell.classList.toggle('moving', cur !== tgt);
  }
  renderStages();
}

const examples={action:{type:'action',source:'injected',action_id:'A02'},doa:{type:'doa',source:'injected',angle_deg:120,frame:'world'},state:{type:'state',source:'injected',state_id:'T03'},expression:{type:'expression',source:'injected',expression_id:'F19',mode:'loop'},stop:{type:'stop',source:'injected'}};
function updateExample(){ $('event-json').value=JSON.stringify(examples[$('event-example').value],null,2); }
function resetCapturedLabels(){
  latestEmotionLabel=null;view?.setFace(video);
  actionCaptureSequence=0;
  $('live-emotion').textContent='默认';$('live-emotion').title='当前为默认表情，尚未捕捉到情绪标签';
  clearCapturedAction();
}
function clearCapturedAction(){
  latestActionCapture=null;
  $('live-action-label').textContent='无';$('live-action-label').title='当前没有待播放的下发动作';
}
function capturedAction(label,actionId=null){
  const protocol=engine.actions.find(item=>item.action===label);
  return catalog.actions.find(item=>item.id===actionId||item.protocol_id===protocol?.action_id);
}
function capturedFace(label){
  return findFace(capturedAction(label)?.screen_id||({awake:'D02',idle:'D01',default:'D01'})[label]);
}
function capturedLabelText(label,{emotion=false,actionId=null}={}){
  const action=capturedAction(label,actionId),face=emotion?capturedFace(label):null;
  const name=emotion?face?.name:action?.name;
  return (name?name+' · ':'')+label;
}
function observeAction(event){
  // Each canonical submission is a command, including consecutive commands with the same label.
  const capture={label:event.label,performance:null};
  latestActionCapture=capture;
  const label=$('live-action-label');
  label.textContent=capturedLabelText(event.label,{actionId:event.action_id});
  label.title=[event.service,event.task_id?'任务 '+event.task_id:'',event.timestamp||event.received_at||'',
    '下发动作的仿真预览，不代表电机执行完成'].filter(Boolean).join(' · ');
  const action=capturedAction(event.label,event.action_id);
  if(action){
    const p={key:'submission:'+ ++actionCaptureSequence,label:action.name+' · '+event.label,
      action,face:null,idleAfter:false};
    capture.performance=p;enqueue(p);
  }
}
function defaultEmotion(){
  latestEmotionLabel='idle';
  $('live-emotion').textContent='默认';$('live-emotion').title='上一表情已播完，恢复默认表情';
  const face=findFace('D01');if(face){view?.setFace(video);playFace(face,'loop','latest');}
}
function observeEmotion(event, face=capturedFace(event.label)){
  const label=$('live-emotion'),changed=latestEmotionLabel!==event.label||faceOwner==='stopped';
  label.textContent=capturedLabelText(event.label,{emotion:true});
  label.title=['最近捕捉的情绪',event.service||'mediad',event.timestamp||event.received_at||''].filter(Boolean).join(' · ');
  latestEmotionLabel=event.label;
  if(!changed)return;
  // The screen follows the latest capture; queued performances retain only body motion.
  if(performing){performing.face=null;performing.faceDone=true;performing.idleAfter=false;}
  for(const pending of performQueue){pending.face=null;pending.idleAfter=false;}
  heldScreen=null;
  if(face){view?.setFace(video);playFace(face,face.id==='D01'?'loop':'once','latest');}
  else{
    video.pause();video.onended=null;++faceGeneration;resumeOnVisible=false;view?.setFace(null);
    $('face-name').textContent='无素材 · '+event.label;$('face-mode').textContent='无素材';
    showError('未找到表情素材：'+event.label);
  }
  settlePerformance();renderQueue();
}
function incoming(event) {
  if(event.type==='emotion_observed'){
    observeEmotion(event);
    log(event,'捕捉情绪 · '+event.label);
    return;
  }
  if(event.type==='action_submitted'){
    observeAction(event);
    log(event,'动作已下发 · '+event.label+(event.task_id?' · 任务 '+event.task_id:''));
    return;
  }
  if (event.type === 'caption') {
    const wasMergingAssistant = (event.kind === 'assistant' && activeAssistantRow && (Date.now() - activeAssistantTs) < 8000);
    appendCaption(event);
    if (event.kind === 'user_final') {
      log(event, '字幕 [用户] ' + event.text);
    } else if (event.kind === 'assistant') {
      const mergedText = activeAssistantRow?.querySelector('.caption-text')?.textContent || event.text;
      if (wasMergingAssistant && $('event-list')?.firstElementChild?.dataset?.captionAssistant === '1') {
        const desc = $('event-list').firstElementChild.querySelector('.event-description');
        if (desc) desc.textContent = '字幕 [回复] ' + mergedText;
      } else {
        log(event, '字幕 [回复] ' + mergedText);
        if ($('event-list')?.firstElementChild) {
          $('event-list').firstElementChild.dataset.captionAssistant = '1';
        }
      }
    }
    return;
  }
  if (event.type === 'board_status') {
    updateBoardStatusUI(event);
    // Log the edge, not every retry: the bridge re-reports offline every few seconds.
    if ('board_online' in event) {
      if (event.board_online === false && lastBoardOnline !== false) log(event, '板端连接断开，桥接重连中');
      if (event.board_online === true && lastBoardOnline === false) log(event, '板端已重新连上');
      lastBoardOnline = event.board_online;
    }
    if (event.detail) log(event, '板端状态 · ' + event.detail);
    return;
  }
  if (event.type === 'board_log') {
    log(event, '[' + (event.logger || 'board').replace(/^voiced::/, '') + '] ' + event.message);
    return;
  }
  if (event.type === 'doa_observed') {
    const angle=event.src_global_deg;
    if(typeof angle!=='number'||!Number.isFinite(angle)||angle<0||angle>360)throw new Error('无效的 src_global_deg');
    setBoardDirection(angle,event.source);
    return;
  }
  if (event.type === 'metric') { recordMetric(event); return; }
  // Where visiond sees faces, a couple of times a second: only the camera window wants it.
  if (event.type === 'faces') {
    if (typeof CustomEvent === 'function') window.dispatchEvent(new CustomEvent('board-faces', {detail: event.faces}));
    return;
  }
  if (event.type === 'pose') {
    // Board head pose: drives the preview joints; uncalibrated, so clamped rather than refused.
    poseSource = 'board';
    if (engine.mode === 'action' && engine.status === 'running') return; // don't cut a paired action short
    engine.setPose(event.joints, {clamp: true});
    return;
  }
  $('last-source').textContent=(sourceNames[event.source]||event.source)+' · '+new Date(event.received_at||Date.now()).toLocaleTimeString('zh-CN',{hour12:false});
  const emotionSuffix = event.emotion ? ' (' + event.emotion + ')' : '';
  log(event,'收到 '+event.type+' · '+(event.action_id||event.expression_id||event.state_id||(event.type==='doa'?event.angle_deg+'°':'')||'') + emotionSuffix);
  switch(event.type){
    case 'action': {
      const p=toPerformance(event);
      if (lastUserCaptionBadge) { lastUserCaptionBadge.hidden = false; lastUserCaptionBadge.textContent = p.live; }
      clearError();enqueue(p);
      break;
    }
    case 'expression': {
      const p=toPerformance(event);
      if(event.source==='board'&&event.emotion){
        observeEmotion({...event,label:event.emotion});
        break;
      }
      // A loop face with no motion is a holding screen, like a state: it never finishes on its own.
      if(p.mode==='loop' && !p.action) holdScreen(p.face,p.live); else enqueue(p);
      break;
    }
    case 'state': {
      const item=catalog.states.find(x=>x.id===event.state_id);
      if(!item)throw new Error('未知状态');
      holdScreen(item,'业务状态 · ' + item.id + ' ' + item.name);
      break;
    }
    case 'doa': if(event.source==='board'&&latestDoaSource!==null)break;if(event.angle_deg===360)throw new Error('事件 DOA 必须小于 360°，后方请用 0°');if(event.frame!=='world')throw new Error('DOA 必须先转换为 world 绝对朝向');heading.setTarget(event.angle_deg);if(event.source!=='board'||latestDoaSource===null)observeDoa(event.angle_deg,event.source);$('doa').value=doaDegrees(event.angle_deg);$('base-target').textContent='目标 '+doaDegrees(event.angle_deg)+'°';break;
    case 'reset':resetAll();break;
    case 'stop':stopAll('外部停止事件');break;
    default:throw new Error('不支持的事件类型');
  }
}
function connectBridge() {
  const stream=new EventSource('/api/events');
  stream.onopen=()=>{
    connected=true;$('connection').classList.add('online');$('connection').lastChild.textContent='在线';
    log({type:'connected',source:'bridge'},knownConnection?'桥接已重连 · 等待新的状态，不补播旧命令':'本地桥接已连接 · 等待板端信号');
    knownConnection=true;
  };
  stream.onmessage=message=>{try{incoming(JSON.parse(message.data));}catch(error){showError('事件未执行：'+error.message);log({type:'event_error',source:'bridge'},error.message);}};
  stream.addEventListener('gap',()=>{disconnectDoa();stopAll('接收队列出现缺口，预览已停止');showError('事件接收不连续，请发送最新状态后再继续。');});
  stream.onerror=()=>{
    disconnectDoa();
    $('connection').classList.remove('online');$('connection').lastChild.textContent='重连中';
    onlineHost=null;void syncFallback(null);void syncBoardSlot(null);serviceStatus.board_online=false;renderBoardServices();
    if(connected){connected=false;stopAll('桥接断开，预览已停止');showError('本地桥接已断开。恢复后请重发当前状态，旧命令不会自动补播。');}
  };
  window.addEventListener('pagehide',()=>stream.close(),{once:true});
}

async function callBoardControl(payload) {
  try {
    const resp = await fetch('/api/board/control', {
      method: 'POST',
      headers: {'Content-Type': 'application/json'},
      body: JSON.stringify(payload),
    });
    const data = await resp.json();
    if(payload.board_ip&&payload.board_ip!==boardListing.current)return data;
    if ('board_online' in data) updateBoardStatusUI(data);
    if (!data.ok) log({type: 'control_error', source: 'bridge'}, '板端操作失败：' + (data.error || resp.status));
    return data;
  } catch (err) {
    log({type: 'control_error', source: 'bridge'}, '板端操作失败：' + err.message);
    return {ok:false,error:err.message};
  }
}

async function switchSlot(){
  const button=$('slot-switch'),host=onlineHost;
  if(button.disabled)return;
  if(!host||host!==boardListing.current||!serviceStatus.board_online||serviceStatus.auth_required)
    return showError('切换槽位前请先连接主板');
  if(!window.confirm('通过 SSH 切换主板 '+host+' 的系统槽位并立即重启？\n\n请确认另一槽位可正常启动。重启期间主板将暂时离线。'))return;
  button.disabled=true;
  button.textContent='切换中…';
  try{
    const result=await callBoardControl({cmd:'switch_slot',board_ip:host,confirmed:true});
    if(!result.ok)return showError(host+' · '+(result.error||'切换结果未知，请核对主板状态'));
    log({type:'slot_switch',source:'local'},'已提交槽位切换和重启命令 · '+host);
    button.textContent='已提交';
    await new Promise(resolve=>setTimeout(resolve,2500));
  }finally{
    button.disabled=false;
    button.textContent='切换槽位';
  }
}

async function toggleAdbNetwork(){
  const button=$('wifi-toggle');
  if(button.disabled)return;
  button.disabled=true;
  const request=async payload=>{
    const response=await fetch('/api/adb/network',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(payload)});
    const data=await response.json();
    if(!response.ok||!data.ok)throw new Error(data.error||'ADB 网络操作失败');
    button.classList.toggle('active',data.enabled);
    button.classList.toggle('offline',!data.enabled);
    button.title='ADB '+data.serial+' · 上次读取网络已'+(data.enabled?'开启':'关闭')+'，点击重新查询并切换';
    return data;
  };
  try{
    const {serial,enabled}=await request({});
    const action=enabled?'关闭':'开启';
    const warning=enabled?'将关闭 NetworkManager 管理的 Wi-Fi 和有线网络，SSH 和无线 ADB 可能断开。请确保可以通过 USB ADB 恢复。':'将开启 NetworkManager 管理的网络，包括 Wi-Fi 和有线网络。';
    if(!window.confirm(action+'网络？\n\nADB 设备：'+serial+'（独立于网页选择的主板 IP）\n'+warning))return;
    await request({serial,enabled:!enabled});
    log({type:'adb_network',source:'local'},'ADB 网络已'+action+' · '+serial);
  }catch(error){
    button.classList.remove('active','offline');
    button.title='ADB 网络状态未知，点击重新查询';
    showError(error.message);
  }finally{button.disabled=false;}
}

function wireControls() {
  $('wifi-toggle').onclick=toggleAdbNetwork;
  $('ssh-terminal').onclick=async()=>{
    const button=$('ssh-terminal'),host=boardListing.current;
    if(button.disabled)return;
    if(!host)return showError('请先选择要登录的主板');
    button.disabled=true;
    try{
      const result=await callBoardControl({cmd:'ssh_terminal',board_ip:host});
      if(!result.ok)return showError(result.error||'无法打开 SSH 控制台');
      log({type:'ssh_terminal',source:'local'},'已请求打开 SSH 控制台 · '+host);
    }finally{button.disabled=false;}
  };
  $('slot-switch').onclick=switchSlot;
  const simulationTabs=['action','emotion'];
  const activateSimulationTab=name=>{
    for(const tab of simulationTabs){
      const active=tab===name,button=$('simulation-tab-'+tab);
      button.classList.toggle('active',active);button.setAttribute('aria-selected',String(active));button.tabIndex=active?0:-1;
      $('simulation-panel-'+tab).hidden=!active;
    }
  };
  for(const [index,name] of simulationTabs.entries()){
    const button=$('simulation-tab-'+name);button.onclick=()=>activateSimulationTab(name);
    button.onkeydown=event=>{
      if(!['ArrowLeft','ArrowRight','Home','End'].includes(event.key))return;
      event.preventDefault();
      const next=event.key==='Home'?'action':event.key==='End'?'emotion':simulationTabs[1-index];
      activateSimulationTab(next);$('simulation-tab-'+next).focus?.();
    };
  }
  $('base-test-form').onsubmit=testBoardBase;
  $('base-test-direction').value='0';
  const servoTabs=['action','base'];
  const activateServoTab=name=>{
    for(const tab of servoTabs){
      const active=tab===name,button=$('servo-tab-'+tab);
      button.classList.toggle('active',active);button.setAttribute('aria-selected',String(active));button.tabIndex=active?0:-1;
      $('servo-panel-'+tab).hidden=!active;
    }
  };
  for(const [index,name] of servoTabs.entries()){
    const button=$('servo-tab-'+name);button.onclick=()=>activateServoTab(name);
    button.onkeydown=event=>{
      if(!['ArrowLeft','ArrowRight','Home','End'].includes(event.key))return;
      event.preventDefault();
      const next=event.key==='Home'?'action':event.key==='End'?'base':servoTabs[1-index];
      activateServoTab(next);$('servo-tab-'+next).focus?.();
    };
  }
  document.querySelectorAll('[data-tab]').forEach(button=>button.onclick=()=>{
    document.querySelectorAll('[data-tab]').forEach(b=>b.classList.toggle('active',b===button));
    for(const id of ['library','joints','signals'])$('panel-'+id).hidden=id!==button.dataset.tab;
  });
  document.querySelectorAll('[data-kind]').forEach(button=>button.onclick=()=>{
    kind=button.dataset.kind;$('search').value='';document.querySelectorAll('[data-kind]').forEach(b=>b.classList.toggle('active',b===button));selectItem(catalog[kind][0]);
  });
  document.querySelectorAll('[data-logfilter]').forEach(button=>button.onclick=()=>{
    applyLogFilter(button.dataset.logfilter);
    if(logFilter==='board')toggleBoardLogMenu();else closeBoardLogMenu();
  });
  $('log-services-all').onclick=()=>{logServices=null;renderLogServiceOptions();applyLogFilter('board');};
  document.addEventListener('click',event=>{if(!$('board-log-picker').contains(event.target))closeBoardLogMenu();});
  document.addEventListener('keydown',event=>{if(event.key==='Escape')closeBoardLogMenu();});
  window.addEventListener('resize',closeBoardLogMenu);
  window.addEventListener('scroll',closeBoardLogMenu);
  document.querySelectorAll('[data-collapse]').forEach(button=>{
    const card=$(button.dataset.collapse), key='robotlab.collapsed.'+button.dataset.collapse;
    const apply=collapsed=>{
      card.classList.toggle('collapsed',collapsed);
      button.setAttribute('aria-expanded',String(!collapsed));
      if(!collapsed) clearUnread(card.id);
      try{localStorage.setItem(key,collapsed?'1':'0');}catch{}
    };
    let saved=null;try{saved=localStorage.getItem(key);}catch{}
    if(saved==='1') apply(true);
    button.onclick=()=>apply(!card.classList.contains('collapsed'));
  });
  $('search').oninput=renderLibrary;
  const manualFace=mode=>{dropQueue('手动播放');playFace(selected,mode,'manual');};
  $('play').onclick=()=>{if(kind==='actions')startAction(selected);else manualFace(kind==='states'?'loop':'full');};
  $('face-full').onclick=()=>manualFace(kind==='states'?'loop':'full');$('face-loop').onclick=()=>manualFace('loop');
  $('face-resume').onclick=()=>video.play().then(()=>{$('face-resume').hidden=true;}).catch(()=>showError('表情未能播放，请检查浏览器的媒体播放设置。'));
  video.onerror=()=>{showError('屏幕视频加载失败，请检查本地服务和素材路径。');};
  $('pause').onclick=()=>{if(engine.paused){engine.resume();if(pausedVideo)video.play().catch(()=>{$('face-resume').hidden=false;});}else{pausedVideo=!video.paused;engine.pause();video.pause();resumeOnVisible=false;}};
  $('stop').onclick=()=>stopAll();$('neutral').onclick=()=>{dropQueue('归中');engine.reset();idleFace();};$('reset-all').onclick=resetAll;
  $('doa').oninput=()=>{const degrees=Number($('doa').value);heading.setTarget(degrees);observeDoa(degrees,'local');$('base-target').textContent='目标 '+doaDegrees(degrees)+'°';};
  $('doa').onchange=()=>log({type:'doa',source:'local',angle_deg:heading.target,frame:'world'},'DOA 目标 '+heading.target+'° · 世界坐标，左转为正');
  $('speed').onchange=()=>{video.playbackRate=Number($('speed').value);log({type:'preview_speed',source:'local'},'预览速度 '+$('speed').value+'×');};
  $('event-example').onchange=updateExample;updateExample();
  $('send-event').onclick=async()=>{
    $('send-event').disabled=true;
    try{
      const event=JSON.parse($('event-json').value);
      event.source='injected';
      const response=await fetch('/api/events',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(event)});
      const result=await response.json();if(!response.ok)throw new Error(result.error||'事件被拒绝');
      $('event-result').textContent='已提交事件 #'+result.event.seq+'；在时间线查看接收和执行。';
    }catch(error){$('event-result').textContent='未发送：'+error.message;}
    finally{$('send-event').disabled=false;}
  };
  $('clear-events').onclick=()=>{eventLog.length=0;$('event-list').replaceChildren();};
  if ($('clear-captions')) $('clear-captions').onclick=()=>{activeInterimRow=null;activeAssistantRow=null;$('caption-list').replaceChildren();};
  $('board-fallback').onchange=changeFallback;
  if ($('board-toggle-btn')) {
    $('board-toggle-btn').onclick = async () => {
      $('board-toggle-btn').disabled = true;
      log({type: 'voice_toggle', source: 'board'}, (boardVoiceActive ? '正在停止' : '正在启动') + '板端 voiced…');
      await callBoardControl({cmd: boardVoiceActive ? 'stop' : 'start'});
      $('board-toggle-btn').disabled = false;
    };
  }
  for (const key of ['volume', 'brightness', 'fan']) {
    const slider = $('board-' + key), label = $('board-' + key + '-value');
    slider.addEventListener('pointerdown', () => { levelBusy[key] = true; });
    slider.oninput = () => { levelBusy[key] = true; label.textContent = slider.value + '%'; };
    slider.onchange = async () => {
      const percent = Number(slider.value);
      await callBoardControl({cmd: key, percent});
      log({type: key, source: 'board'}, ({volume: '音量', brightness: '屏幕亮度', fan: '风扇转速'})[key] + ' → ' + percent + '%');
      levelBusy[key] = false;
    };
  }
  $('board-host-chip').onclick=event=>{event.stopPropagation();toggleBoardMenu();};
  $('board-menu').onclick=event=>event.stopPropagation();
  document.addEventListener('click',()=>{if(!$('board-menu').hidden)toggleBoardMenu(false);});
  document.addEventListener('keydown',event=>{if(event.key==='Escape'&&!$('board-menu').hidden){toggleBoardMenu(false);$('board-host-chip').focus();}});
  $('board-rescan').onclick=()=>loadBoards(true);
  $('clear-perf').onclick=()=>{perfTurns.clear();renderPerf();};
  $('board-add').onsubmit=event=>{event.preventDefault();const host=$('board-add-input').value.trim();if(host){$('board-add-input').value='';selectBoard(host);}};
  $('board-auth-form').onsubmit=event=>{event.preventDefault();const pw=$('board-auth-password').value;if(pw&&authHost)selectBoard(authHost,pw);};
  $('board-auth-cancel').onclick=()=>{$('board-auth').close();authHost=null;fetch('/api/board/status').then(r=>r.json()).then(st=>{if(!st.auth_required)updateBoardStatusUI(st);}).catch(()=>{});};
  $('export-events').onclick=()=>{
    const blob=new Blob([eventLog.map(e=>JSON.stringify(e)).join('\n')+'\n'],{type:'application/x-ndjson'});
    const url=URL.createObjectURL(blob),anchor=document.createElement('a');anchor.href=url;anchor.download='robot-events-'+new Date().toISOString().replaceAll(':','-')+'.jsonl';anchor.click();setTimeout(()=>URL.revokeObjectURL(url),1000);
  };
  document.addEventListener('visibilitychange',()=>{
    lastFrame=performance.now();
    if(document.hidden){resumeOnVisible=!video.paused;video.pause();}
    else if(resumeOnVisible && faceOwner!=='stopped'){
      resumeOnVisible=false;video.play().catch(()=>{$('face-resume').hidden=false;});
    }
  });
}

async function boot() {
  const getJSON=async path=>{const response=await fetch(path);if(!response.ok)throw new Error('资源加载失败：'+path);return response.json();};
  const [assets,actions]=await Promise.all([getJSON('/data/catalog.json'),getJSON('/data/ServoActionList.json')]);
  catalog=assets;engine=new MotionEngine(actions,{onEvent:motionEvent});view=new RobotView($('viewport'));
  await view.load();$('loading').hidden=true;view.setFace(video);buildJoints();wireControls();buildActionTests();buildSimulations();buildFixedLog();
  selectItem(catalog.actions.find(x=>x.id==='A02')||catalog.actions[0]);idleFace();resetCapturedLabels();resetDoaDirection();connectBridge();
  log({type:'ready',source:'simulator',simulated:true},'STP 模型就绪 · 7 个表达关节 + 1 个 DOA 底座 · 实板联调监控台已启动');
  if (window.location?.hostname) {
    fetch('/api/board/status').then(r => r.json()).then(updateBoardStatusUI).catch(() => {});
  }
  lastFrame=performance.now();
  const frame=now=>{
    const dt=document.hidden?0:Math.max(0,(now-lastFrame)/1000)*Number($('speed').value);lastFrame=now;
    engine.tick(dt);heading.tick(dt);
    if(performing?.motionDone && !performing.faceDone && !engine.paused && (performing.waited+=dt)>FACE_GRACE_S){
      sequenceLog(performing.label+' 的表情 '+FACE_GRACE_S+' 秒没播完，跳过');performing.faceDone=true;settlePerformance();
    }view.setPose(engine.pose);view.setBaseHeading(heading.current);view.render();
    if(now-lastUI>80){updateUI();lastUI=now;}
    requestAnimationFrame(frame);
  };
  requestAnimationFrame(frame);
}
boot().catch(error=>{
  $('loading').hidden=true;
  const message=error.message==='Failed to fetch'?'本地服务不可用或预览资源未能加载。':'预览启动失败：'+error.message;
  showError(message,{startup:true});$('play').disabled=true;
  $('reload-preview').onclick=()=>window.location.reload();
});
