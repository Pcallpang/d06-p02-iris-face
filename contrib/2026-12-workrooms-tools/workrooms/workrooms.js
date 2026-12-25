function createWorkrooms(host) {
  const normalize = value => String(value || '').replaceAll('/', '\\').replace(/\\+$/, '').toLowerCase();
  const identity = session => session.id + '@' + (session.startedAt || session.sessionId || session.cwd);
  const threshold = meta => Number.isFinite(meta?.window) && meta.window > 0 && Number.isFinite(meta.usage?.in) && meta.usage.in >= meta.window * .8 && meta.usage.in <= meta.window;
  const sensitive = text => /(?:sk-[\w-]{12,}|bearer\s+\S+|(?:password|secret|api[_-]?key|token|비밀번호|인증키)\s*[:=]\s*\S+)/i.test(text);
  function absorb(room, text) {
    let code = false;
    for (const raw of String(text || '').split('\n')) {
      if (/^\s*(?:~~~|\x60{3})/.test(raw)) { code = !code; continue; }
      if (code || sensitive(raw)) continue;
      const line = raw.trim().replace(/\*\*/g, '').replace(/^(?:[-*•]|\d+[.)])\s+/, '');
      const summary = line.match(/^인수인계 요약\s*[:：]\s*(.{2,350})$/);
      if (summary) { room.summary = summary[1]; continue; }
      const match = line.match(/^(?:결정|확정 사항|기억할 사항)\s*[:：]\s*(.{2,180})$/);
      if (!match) continue;
      const title = match[1].trim();
      if (!title || /^(없음|없습니다|미정|예시|해당 없음)[.。]?$/.test(title)) continue;
      if (!room.notes.includes(title)) room.notes.push(title);
    }
  }
  function context(room) {
    return room.notes.slice(-8).map(note => '결정: '+note).join('\n');
  }
  function sortGroup(items, order) {
    if (!Array.isArray(order) || !order.length) return items;
    const rank = new Map(order.map((id, i) => [id, i]));
    return items.map((item, i) => ({ item, k: rank.has(item.id) ? rank.get(item.id) : -items.length + i }))
      .sort((a, b) => a.k - b.k).map(entry => entry.item);
  }
  function reorderIds(currentIds, fromId, toId, after) {
    const next = currentIds.filter(id => id !== fromId);
    if (!toId) { next.unshift(fromId); return next; }
    const idx = next.indexOf(toId);
    if (idx < 0) { next.unshift(fromId); return next; }
    next.splice(after ? idx + 1 : idx, 0, fromId);
    return next;
  }
  const stripMdLinks = s => String(s || '').replace(/\[([^\]]+)\]\((?:[^()\s]+|\([^()\s]*\))+\)/g, '$1');
  function cleanSnippet(text, maxLen) {
    let code = false;
    const out = [];
    for (const raw of String(text || '').split('\n')) {
      if (/^\s*(?:~~~|\x60{3})/.test(raw)) { code = !code; continue; }
      if (code || sensitive(raw)) continue;
      const line = stripMdLinks(raw.trim())
        .replace(/^#+\s*/, '')
        .replace(/^(?:[-*•]|\d+[.)])\s+/, '')
        .replace(/[*`_]/g, '')
        .trim();
      if (!line || /^[-=─━]{3,}$/.test(line)) continue;
      out.push(line);
      if (out.join(' ').length >= maxLen) break;
    }
    const joined = out.join(' ').replace(/\s+/g, ' ').trim();
    return joined.length > maxLen ? joined.slice(0, maxLen - 1) + '…' : joined;
  }
  const EDIT_TOOLS = /^(?:Edit|Write|MultiEdit|NotebookEdit|edit_file|write_file|apply_patch|replace_file_content|multi_replace_file_content)$/i;
  function extractPaths(text) {
    const found = [];
    const s = String(text || '');
    for (const m of s.matchAll(/file:\/\/\/([A-Za-z]:\/(?:[^()\s"'<>]+|\([^()\s"'<>]*\))+)/g)) {
      try { found.push(decodeURIComponent(m[1]).replace(/\//g, '\\')); } catch { found.push(m[1].replace(/\//g, '\\')); }
    }
    for (const m of s.matchAll(/\b([A-Za-z]:\\[^\r\n"'`<>|*?]+?\\[^\\\r\n"'`<>|*?][^\\\r\n"'`<>|*?]*\.[A-Za-z0-9]{1,8})\b/g)) {
      found.push(m[1].replace(/[.,;:)\]]+$/, ''));
    }
    return found.filter(p => !/\\(?:scratch|Temp|\.system_generated)\\/i.test(p) && !/\\\.[^\\]+$/.test(p) && !sensitive(p));
  }
  function extractKeyLines(text, maxLen, maxLines = 10) {
    let code = false;
    const lines = [];
    let total = 0;
    for (const raw of String(text || '').split('\n')) {
      if (/^\s*(?:~~~|\x60{3})/.test(raw)) { code = !code; continue; }
      if (code || sensitive(raw)) continue;
      const trimmed = raw.trim();
      if (!trimmed || /^[-=─━]{3,}$/.test(trimmed) || /^\|[-:\s|]+\|$/.test(trimmed)) continue;
      const line = stripMdLinks(trimmed)
        .replace(/^#+\s*/, '▸ ')
        .replace(/[*`]/g, '')
        .replace(/\s+/g, ' ')
        .trim();
      if (!line || line === '▸') continue;
      const piece = line.length > 180 ? line.slice(0, 179) + '…' : line;
      if (total + piece.length + 1 > maxLen && lines.length > 0) break;
      lines.push(piece);
      total += piece.length + 1;
      if (lines.length >= maxLines) break;
    }
    return lines.join('\n');
  }
  function extractNextActions(replies) {
    const out = [];
    const seen = new Set();
    const push = (s) => {
      const clean = stripMdLinks(s).replace(/[*`]/g, '').replace(/\s+/g, ' ').trim();
      if (!clean || clean.length < 4 || sensitive(clean)) return;
      const key = clean.slice(0, 40);
      if (seen.has(key)) return;
      seen.add(key);
      out.push(clean.length > 160 ? clean.slice(0, 159) + '…' : clean);
    };
    for (const rep of replies.slice(-2)) {
      let code = false;
      for (const raw of String(rep.text || '').split('\n')) {
        if (/^\s*(?:~~~|\x60{3})/.test(raw)) { code = !code; continue; }
        if (code || sensitive(raw)) continue;
        const t = raw.trim();
        if (/^-\s*\[\s\]\s+/.test(t)) { push(t.replace(/^-\s*\[\s\]\s+/, '')); continue; }
        if (/^(?:[-*•]|\d+[.)])\s+/.test(t) && /(?:남은|다음|주의|적용 방법|재시작|새로고침|확인 필요|미완료|필요|예정|해야)/.test(t)) {
          push(t.replace(/^(?:[-*•]|\d+[.)])\s+/, ''));
        }
      }
    }
    return out.slice(-6);
  }
  const isWaitNote = text => {
    const t = String(text || '').trim();
    return t.length < 130 && /(?:잠시만 기다려|진행하고 있습니다|확인하고 있습니다|검증하고 있습니다|기다리고 있습니다)/.test(t);
  };
  function buildHandoff(items) {
    if (!Array.isArray(items) || !items.length) return '';
    // 1) 전체 요청 흐름: 첫 핵심 요청 + 최근 최대 4개 요청
    const allUsers = items.filter(it => it?.kind === 'user' && it.text && !/^\[이미지\]$/.test(it.text.trim()));
    const userLines = [];
    const userSeen = new Set();
    const addUser = (tag, it) => {
      const s = cleanSnippet(it.text, 140);
      if (!s || userSeen.has(s)) return;
      userSeen.add(s);
      userLines.push((tag ? tag + ': ' : '- ') + s);
    };
    const firstMeaningful = allUsers.find(u => cleanSnippet(u.text, 40).length >= 6);
    if (firstMeaningful) addUser('최초 목표', firstMeaningful);
    for (const u of allUsers.slice(-5)) addUser('', u);

    // 2) 완료한 작업 및 핵심 결과 (대기 안내 문구 제외, 최근 4개 실질 답변을 시간순으로 구조화)
    const allReplies = items.filter(it => it?.kind === 'assistant' && it.text && cleanSnippet(it.text, 20).length >= 8 && !isWaitNote(it.text));
    const recentReplies = allReplies.slice(-4);
    const workParts = [];
    recentReplies.forEach((rep, idx) => {
      const isLast = idx === recentReplies.length - 1;
      const body = extractKeyLines(rep.text, isLast ? 780 : 240, isLast ? 12 : 4);
      if (body) workParts.push(body);
    });

    // 3) 수정·생성한 파일 경로 (도구 호출 우선 + 최근 답변 본문 보조)
    const edited = [];
    const seenPath = new Set();
    const addPath = (p) => {
      const norm = p.toLowerCase();
      if (seenPath.has(norm)) return;
      seenPath.add(norm);
      edited.push(p);
    };
    for (let i = items.length - 1; i >= 0 && edited.length < 12; i--) {
      const it = items[i];
      if (it?.kind === 'tool' && EDIT_TOOLS.test(String(it.name || ''))) {
        for (const p of extractPaths(it.detail)) addPath(p);
      }
    }
    if (edited.length < 12) {
      for (let i = recentReplies.length - 1; i >= 0 && edited.length < 12; i--) {
        for (const p of extractPaths(recentReplies[i].text)) {
          if (edited.length >= 12) break;
          addPath(p);
        }
      }
    }

    // 4) 남은 할 일 / 적용·주의사항
    const nextActions = extractNextActions(recentReplies);

    const sections = [];
    if (userLines.length) sections.push('[작업 흐름]\n' + userLines.slice(0, 6).join('\n'));
    if (workParts.length) sections.push('[완료한 작업 및 핵심 결과]\n' + workParts.join('\n---\n'));
    if (edited.length) sections.push('[수정·관련 파일]\n' + edited.map(p => '- ' + p).join('\n'));
    if (nextActions.length) sections.push('[남은 할 일 / 주의사항]\n' + nextActions.map(a => '- ' + a).join('\n'));
    const result = sections.join('\n\n').trim();
    return result.length > 2600 ? result.slice(0, 2599) + '…' : result;
  }
  const fallbackSummary = buildHandoff;
  function dismissRecord(store, id) {
    if (!store || !id) return false;
    if (!Array.isArray(store.dismissed)) store.dismissed = [];
    if (!store.dismissed.includes(id)) store.dismissed.push(id);
    if (store.archive && id in store.archive) delete store.archive[id];
    if (Array.isArray(store.normalOrder)) store.normalOrder = store.normalOrder.filter(item => item !== id);
    if (Array.isArray(store.rooms)) {
      for (const room of store.rooms) {
        if (Array.isArray(room.order)) room.order = room.order.filter(item => item !== id);
      }
    }
    return true;
  }
  if (!host) return {normalize, identity, absorb, threshold, context, sortGroup, reorderIds, fallbackSummary, buildHandoff, dismissRecord};
  const { $, esc, api, statusText, viewStatus, select, shortPath, render } = host;
  const key = 'iris.workrooms.v2';
  function read(){
    const saved=localStorage.getItem(key);
    if(saved)return JSON.parse(saved);
    const legacy=JSON.parse(localStorage.getItem('iris.workrooms.v1')||'null');
    if(!legacy)return {rooms:[],links:{},archive:{},seen:{}};
    for(const room of legacy.rooms){
      room.pin=room.pin&&Object.values(legacy.links).includes(room.key);
      if(legacy.links[room.ready?.source]!==room.key)delete room.ready;
      delete room.blank;
    }
    return legacy;
  }
  let data = read(), drag = null, timer, activePanel, panelRoom, lastKey, lastStatus = new Map();
  const foldKey=key+'.folds',recentKey=key+'.recentTop',autoCleanKey=key+'.autoClean';
  let folded=new Set(['archive']);
  try {const saved=JSON.parse(localStorage.getItem(foldKey));if(Array.isArray(saved))folded=new Set(saved);} catch {}
  const recentTop=new Map();
  try {const saved=JSON.parse(sessionStorage.getItem(recentKey)||'[]');if(Array.isArray(saved))for(const [k,v] of saved)if(k&&Number.isFinite(v))recentTop.set(k,v);} catch {}
  function persistRecent(){try{sessionStorage.setItem(recentKey,JSON.stringify([...recentTop.entries()]));}catch{}}
  const touchRecent=(id)=>{if(!id)return;recentTop.set(id,Date.now());persistRecent();};
  let autoClean=true;
  try {const v=localStorage.getItem(autoCleanKey);if(v==='0')autoClean=false;} catch {}
  const setAutoClean=(on)=>{autoClean=!!on;try{localStorage.setItem(autoCleanKey,autoClean?'1':'0');}catch{}};
  const sessionActivityMs=(s)=>Math.max(Number(s.lastOutputAt)||0,Date.parse(s.resumedAt||'')||0,Date.parse(s.switchedAt||'')||0,Date.parse(s.startedAt||'')||0,recentTop.get(identity(s))||0);
  const idleCandidates=(minAgeMs=0)=>{
    const curId=host.current()?.id,now=Date.now();
    return host.sessions().filter(s=>s.id!==curId&&s.status==='idle'&&viewStatus(s)==='idle'&&(now-sessionActivityMs(s))>=minAgeMs)
      .sort((a,b)=>sessionActivityMs(a)-sessionActivityMs(b));
  };
  let sweeping=false;
  async function sweepIdle(manual=false){
    if(sweeping)return;
    const alive=host.sessions().filter(s=>!['dead','exited','orphan'].includes(s.status));
    let targets=[];
    if(manual){
      targets=idleCandidates(0);
      if(!targets.length)return say('정리할 대기 세션이 없습니다.');
    }else {
      if(!autoClean||alive.length<=5)return;
      const excess=alive.length-5;
      targets=idleCandidates(2*60*60*1000).slice(0,excess);
      if(!targets.length)return;
    }
    sweeping=true;
    let closed=0;
    try {
      for(const s of targets){
        try {await api('DELETE','/api/sessions/'+s.id);closed+=1;}catch{}
      }
      if(closed>0)say(manual?`안 쓰는 대기 세션 ${closed}개를 닫았습니다.`:`2시간 이상 방치된 대기 세션 ${closed}개를 자동 정리했습니다.`);
    }finally {sweeping=false;}
  }
  setTimeout(()=>sweepIdle(false),30000);
  setInterval(()=>sweepIdle(false),5*60*1000);
  const queued=new Map();
  function persistFolds(){try{localStorage.setItem(foldKey,JSON.stringify([...folded]));}catch{say('목록 상태를 저장하지 못했습니다.');}}
  const button = (action, label, cls='wr-link') => '<button type="button" class="'+cls+'" data-wr="'+esc(action)+'">'+label+'</button>';
  const roomOf = session => session && data.rooms.find(room => room.key === data.links[identity(session)]);
  const pinned = session => roomOf(session)?.pin;
  const members = room => host.sessions().filter(session => roomOf(session) === room);
  const visibleRoom = room => room.pin || room.key!==normalize(room.path) || members(room).length>0;
  const hasTransfer = room => !!room?.ready && roomOf(known(room.ready.source))===room;
  const known = id => host.sessions().find(session => identity(session) === id);
  const isDismissed = id => Array.isArray(data.dismissed) && data.dismissed.includes(id);
  const drawer = document.createElement('aside');
  drawer.id = 'wr-panel'; drawer.hidden = true; drawer.setAttribute('aria-label','업무방');
  const toast = document.createElement('div'); toast.id = 'wr-toast'; toast.hidden = true; toast.setAttribute('role','status');
  const style = document.createElement('style'); style.textContent = `
  #view-head{container-type:inline-size}
  .vh-usage:not(:empty){display:inline-flex;align-items:center;gap:7px;font-variant-numeric:tabular-nums}
  .ctx-meter{width:84px;height:8px;border-radius:3px;background:linear-gradient(to right,var(--iris) var(--filled),var(--line-2) var(--filled));mask:repeating-linear-gradient(to right,#000 0 calc(10% - 1px),transparent calc(10% - 1px) 10%)}
  .vh-usage:is(.warn,.bad) .ctx-meter{--iris:currentColor}
  @container(max-width:760px){.ctx-meter{width:54px}.ctx-label{display:none}}
  @container(max-width:560px){#view-head>.vh-combo{min-width:0}.ctx-meter{width:40px}}
  @container(max-width:420px){.ctx-meter{display:none}}
  #wr-panel{position:fixed;inset:48px 0 0 auto;width:min(390px,100%);background:var(--surface);border-left:1px solid var(--line-2);box-shadow:-12px 0 42px #0005;z-index:22;padding:0 18px 24px;overflow:auto;overflow-wrap:anywhere}
  #wr-panel h3{font-size:13px;margin:20px 0 4px;color:var(--ink-2)}#wr-panel p,#wr-panel small,.wr-dim{color:var(--ink-2);font-size:12px}#wr-panel small{display:block;margin-top:3px}
  .wr-flex,.wr-row,.wr-group,#wr-tools{display:flex;align-items:center;gap:8px}.wr-flex,.wr-group{justify-content:space-between}.wr-row{padding:9px 0;border-bottom:1px solid var(--line)}.wr-grow{flex:1;min-width:0;text-align:left;overflow-wrap:anywhere;white-space:pre-wrap}
  .wr-link{color:var(--iris);font-size:12px;padding:5px 4px;white-space:nowrap}.wr-link:hover,.wr-grow:hover{color:var(--ink)}#wr-panel form{display:grid;gap:12px;margin-top:16px}#wr-panel input:not([type=checkbox]),#wr-panel select{background:var(--raised);color:var(--ink);font:inherit;border-radius:8px;border:1px solid var(--line-2);padding:9px;width:100%;min-width:0}
  .wr-group{font-size:12px;color:var(--ink-2);margin:9px 4px 4px;padding-top:6px;border-top:1px solid var(--line)}#wr-tools{padding:5px 14px;border-bottom:1px solid var(--line);flex-wrap:wrap}#wr-tools span{flex:1;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;min-width:50px;color:var(--ink-2);font-size:12px}
  #wr-toast{position:fixed;bottom:128px;left:50%;transform:translateX(-50%);background:var(--overlay);padding:10px 15px;z-index:30;border-radius:9px;max-width:80vw}#wr-panel .wr-title{position:sticky;top:0;background:var(--surface);height:54px;border-bottom:1px solid var(--line)}.wr-room{width:100%;text-align:left}.rail-hidden .wr-group,.rail-hidden .wr-room .wr-status{display:none!important}.wr-room .wr-status{font-size:11px;color:var(--ink-3)}.wr-room:focus-visible{outline:1px solid var(--iris)}
  .wr-toggle,.wr-entry,.wr-choice{display:flex;align-items:center;gap:7px;text-align:left;min-width:0;flex:1;padding:7px 4px;border-radius:6px}
  .wr-toggle svg,.wr-add svg{flex:none}.wr-toggle[aria-expanded=true] svg{transform:rotate(90deg)}
  .wr-toggle:hover,.wr-entry:hover,.wr-choice:hover,.wr-add:hover{background:var(--overlay);color:var(--ink)}
  .wr-toggle span,.wr-entry span,.wr-entry small{overflow:hidden;white-space:nowrap;text-overflow:ellipsis;min-width:0}
  .wr-toggle small{margin-left:auto;color:var(--ink-3)}.wr-group>.wr-toggle{font-weight:650}
  .wr-branch{display:flex;align-items:center;gap:4px;margin:2px 4px;border-radius:6px}.wr-branch.current{color:var(--iris)}
  .wr-branch.dragging{opacity:.4}.wr-branch.wr-drop-before{box-shadow:inset 0 2px 0 var(--iris)}.wr-branch.wr-drop-after{box-shadow:inset 0 -2px 0 var(--iris)}
  .wr-branch.wr-drop-into,.wr-group.wr-drop-into,.wr-empty.wr-drop-into{background:color-mix(in srgb,var(--iris) 16%,transparent);outline:1px dashed var(--iris);border-radius:6px}
  .wr-add{display:grid;place-items:center;width:27px;height:27px;border-radius:6px;color:var(--ink-2)}
  .wr-child,.wr-day{margin-left:13px;border-left:1px solid var(--line-2);padding-left:6px}
  .wr-day{font-size:12px;color:var(--ink-2)}.wr-day>.wr-toggle,.wr-day>.wr-entry{width:100%}.wr-entry{display:grid;width:100%;gap:3px;padding:7px 9px;font-size:13px}
  .wr-item{display:flex;align-items:center;gap:2px;width:100%;min-width:0}.wr-item .wr-entry{flex:1;min-width:0}
  .wr-del{flex:none;display:grid;place-items:center;width:24px;height:24px;border-radius:6px;color:var(--ink-3);opacity:.65;font-size:12px;line-height:1}
  .wr-item:hover .wr-del,.wr-del:focus-visible{opacity:1}.wr-del:hover{background:var(--overlay);color:var(--bad,#e5534b)}.wr-danger{color:var(--bad,#e5534b)}
  .wr-edit{display:block;width:100%;min-height:280px;margin:10px 0 12px;padding:10px 12px;border-radius:8px;border:1px solid var(--line-2);background:var(--raised);color:var(--ink);font:12.5px/1.55 inherit;resize:vertical;box-sizing:border-box}
  .wr-entry small,.wr-empty{color:var(--ink-3);font-size:11px}.wr-empty{padding:8px}.wr-entry.current{background:var(--overlay);color:var(--iris)}
  .wr-search{width:100%;box-sizing:border-box;border:1px solid var(--line-2);border-radius:7px;padding:8px 10px;background:var(--raised);color:var(--ink);font:inherit}
  .wr-choice{display:block;width:100%;padding:12px;border-bottom:1px solid var(--line);overflow-wrap:anywhere}.wr-choice small{color:var(--ink-3)}
  .rail-hidden .wr-branch,.rail-hidden .wr-day,.rail-hidden .wr-child:not(.srow),.rail-hidden #wr-archive,.rail-hidden .wr-empty{display:none!important}
  .rail-hidden .wr-child{margin:0;border:none}#wr-archive [hidden]{display:none!important}
  `;
  const tools = document.createElement('div');tools.id='wr-tools';
  const pin = document.createElement('button');pin.className='wr-link';pin.dataset.wr='toggle';
  document.head.append(style);document.body.append(drawer,toast);$('#view-head').after(tools);$('#btn-folder').after(pin);
  function say(message) { toast.textContent=message;toast.hidden=false;clearTimeout(timer);timer=setTimeout(()=>toast.hidden=true,4300); }
  function pruneArchive() {
    const entries=Object.values(data.archive||{});
    if(entries.length>200){
      const liveIds=new Set(host.sessions().map(identity));
      const keep=entries.filter(e=>liveIds.has(e.id));
      const rest=entries.filter(e=>!liveIds.has(e.id)).sort((a,b)=>String(b.time||'').localeCompare(String(a.time||''))).slice(0,Math.max(0,200-keep.length));
      data.archive=Object.fromEntries([...keep,...rest].map(e=>[e.id,e]));
    }
    if(Array.isArray(data.dismissed)&&data.dismissed.length>300)data.dismissed=data.dismissed.slice(-300);
  }
  function save() {
    pruneArchive();
    const json=JSON.stringify(data);
    try { if(localStorage.getItem(key)!==json)localStorage.setItem(key,json);return true; }
    catch {say('업무방을 저장하지 못했습니다. 대화 기록은 유지됩니다.');return false;}
  }
  const close = () => {drawer.hidden=true;activePanel=null;};
  function panel(title,html,kind='',room=null,extra='') {
    activePanel=kind;panelRoom=room;
    drawer.innerHTML='<div class="wr-flex wr-title"><strong>'+esc(title)+'</strong><span class="wr-flex">'+(extra||'')+button('close','닫기')+'</span></div>'+html;
    drawer.hidden=false;drawer.scrollTop=0;
  }
  function remember(session) {
    const room=roomOf(session),label=room?.name||'일반 작업';
    const id=identity(session);
    const previous=data.archive[id];
    data.archive[id]={id,room:room?.key??null,path:session.recordPath||previous?.path,agent:session.agent,title:sensitive(session.title||'')?label:session.title||shortPath(session.cwd),time:session.startedAt};
    for(const earlier of session.previous||[]){
      if(!earlier.recordPath)continue;
      const priorId=id+'@'+earlier.recordPath;
      if(isDismissed(priorId))continue;
      data.archive[priorId]={id:priorId,room:room?.key??null,path:earlier.recordPath,agent:earlier.agent,title:label+' · 이전 대화',time:earlier.until};
    }
  }
  function assign(session,room){
    const id=identity(session),previous=roomOf(session);
    if(previous===room)return;
    if(previous?.ready?.source===id)delete previous.ready;
    if(room){
      data.links[id]=room.key;room.last=id;
      remember(session);
    }else {
      delete data.links[id];
      for(const record of Object.values(data.archive)){
        if(record.id===id||record.id.startsWith(id+'@'))record.room=null;
      }
    }
  }
  function nameRoom(session,existing){
    if(!existing&&!session)return;
    panel(existing?'업무방 이름 변경':'현재 대화만 고정','<form><label>업무방 이름<input required maxlength="60" style="display:block;width:100%;margin:12px 0;padding:10px;background:var(--raised);color:var(--ink);font:inherit"></label><button class="text-btn accent">저장</button></form>');
    const field=drawer.querySelector('input');
    field.value=existing?.name||(!sensitive(session?.title||'')?session?.title||'':'').slice(0,60);
    field.focus();field.select();
    drawer.querySelector('form').onsubmit=event=>{
      event.preventDefault();const name=field.value.trim();
      if(!name||sensitive(name))return say('비밀값이 없는 업무방 이름을 입력하세요.');
      if(data.rooms.some(item=>item!==existing&&visibleRoom(item)&&item.name===name))return say('이미 있는 업무방 이름입니다. 다른 이름을 입력하세요.');
      if(existing)existing.name=name;
      else {
        if(!known(identity(session)))return say('대화를 다시 선택하세요.');
        const room={key:crypto.randomUUID(),path:session.cwd,name,pin:true,tasks:[],notes:[]};
        data.rooms.push(room);assign(session,room);folded.delete('rooms');persistFolds();
      }
      if(!save()){data=read();return close();}
      close();render();
    };
  }
  function open(room) {
    const group=members(room).sort((first,second)=>String(second.startedAt).localeCompare(String(first.startedAt)));
    const session=group.find(item=>identity(item)===room.last)||group[0];
    close();
    if(hasTransfer(room)) return start(room,room.ready);
    if(room.blank) return start(room,null);
    if(session)select(session.id);else start(room,null);
  }
  function start(room,transfer) {
    if(host.dirty()){say('작성 중인 입력이나 첨부를 먼저 정리해 주세요.');return;}
    close();host.home(transfer?.path||room.path,transfer?.agent,transfer?.model,transfer?.effort,room.key);
    if(transfer) say('인수인계 준비 완료 · 다음 요청부터 새 대화가 시작됩니다.');
  }
  function pendingRoom(){return !host.current()&&data.rooms.find(room=>room.pin&&room.key===host.folder()?.workroom);}
  const arrow='<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m9 18 6-6-6-6"/></svg>';
  function toggle(id,label,count){
    return '<button type="button" class="wr-toggle" data-wr="fold:'+esc(id)+'" aria-expanded="'+!folded.has(id)+'">'+arrow+'<span>'+esc(label)+'</span><small>'+count+'</small></button>';
  }
  const archive=document.createElement('li');archive.id='wr-archive';
  archive.innerHTML='<div class="wr-group"></div><div><input class="wr-search" type="search" aria-label="보관함 검색" placeholder="대화 제목 또는 업무방 검색"><div></div></div>';
  const search=archive.querySelector('input');
  search.oninput=()=>drawArchive();
  function ordered(){
    const ids=new Set();
    for(const session of host.sessions()){
      const id=identity(session);
      ids.add(id);
      for(const prior of session.previous||[]){
        const priorId=id+'@'+prior.recordPath;
        if(prior.recordPath&&!isDismissed(priorId))ids.add(priorId);
      }
    }
    return Array.from(ids,id=>data.archive[id]).filter(rec=>rec&&!isDismissed(rec.id)).sort((first,second)=>String(second.time).localeCompare(String(first.time)));
  }
  function entry(rec,live,roomName){
    const date=new Date(rec.time);
    const info=[roomName,Number.isFinite(+date)?date.toLocaleDateString('ko-KR'):'',live?statusText(live):'기록 보기'].filter(Boolean).join(' · ');
    const btn='<button class="wr-entry'+(live&&live.id===host.current()?.id?' current':'')+'" data-wr="record:'+esc(rec.id)+'" title="'+esc(rec.title)+'"><span>'+esc(rec.title)+'</span><small>'+esc(info)+'</small></button>';
    if(live)return btn;
    return '<div class="wr-item">'+btn+'<button type="button" class="wr-del" data-wr="remove:'+esc(rec.id)+'" title="이전 대화 지우기" aria-label="이전 대화 지우기">✕</button></div>';
  }
  function byDate(records,scope,add){
    const day=date=>Date.UTC(date.getFullYear(),date.getMonth(),date.getDate());
    const today=day(new Date()),groups=new Map();
    for(const rec of records){
      const age=(today-day(new Date(rec.time)))/86400000;
      const label=age<=0?'오늘':age===1?'어제':age<7?'최근 7일':age<30?'최근 30일':'이전 대화';
      if(!groups.has(label))groups.set(label,[]);
      groups.get(label).push(rec);
    }
    for(const [label,items] of groups){
      const id=scope+':'+label;
      add(toggle(id,label,items.length),folded.has(id)?[]:items);
    }
  }
  function drawArchive(records=ordered()){
    archive.firstElementChild.innerHTML=toggle('archive','대화 보관함',records.length);
    archive.lastElementChild.hidden=folded.has('archive');
    if(folded.has('archive'))return;
    const term=search.value.trim().toLowerCase(),names=new Map(data.rooms.map(item=>[item.key,item.name]));
    const name=rec=>names.get(rec.room)||'일반 작업';
    const matches=records.filter(rec=>(rec.title+' '+name(rec)).toLowerCase().includes(term));
    const live=new Map(host.sessions().map(item=>[identity(item),item]));
    const html=items=>items.map(rec=>entry(rec,live.get(rec.id),name(rec))).join('');
    let result='';
    if(term)result=html(matches);
    else byDate(matches,'archive',(heading,items)=>result+='<div class="wr-day">'+heading+html(items)+'</div>');
    search.nextElementSibling.innerHTML=result||'<div class="wr-empty">'+(term?'검색 결과가 없습니다.':'보관된 대화가 없습니다.')+'</div>';
  }
  function clearDrop(list){
    if(!list)return;
    list.querySelectorAll('.dragging,.drop-before,.drop-after,.wr-drop-before,.wr-drop-after,.wr-drop-into').forEach(el=>{
      el.classList.remove('dragging','drop-before','drop-after','wr-drop-before','wr-drop-after','wr-drop-into');
    });
  }
  function syncMainOrder(records){
    try {
      const liveIds=new Map(host.sessions().map(s=>[identity(s),s.id]));
      const rooms=data.rooms.filter(item=>item.pin);
      const seq=[];
      for(const r of rooms){
        const items=sortGroup(records.filter(rec=>rec.room===r.key),r.order);
        for(const rec of items){const sid=liveIds.get(rec.id);if(sid&&!seq.includes(sid))seq.push(sid);}
      }
      const regular=sortGroup(records.filter(rec=>liveIds.has(rec.id)&&!rooms.some(item=>item.key===rec.room)),data.normalOrder);
      for(const rec of regular){const sid=liveIds.get(rec.id);if(sid&&!seq.includes(sid))seq.push(sid);}
      for(const s of host.sessions())if(!seq.includes(s.id))seq.push(s.id);
      localStorage.setItem('iris.order',JSON.stringify(seq));
    } catch {}
  }
  function moveRoom(fromRoom,toRoom,after){
    if(!fromRoom||!toRoom||fromRoom===toRoom)return;
    const from=data.rooms.indexOf(fromRoom);if(from<0)return;
    data.rooms.splice(from,1);
    let to=data.rooms.indexOf(toRoom);if(to<0){data.rooms.splice(from,0,fromRoom);return;}
    if(after)to+=1;
    data.rooms.splice(to,0,fromRoom);
    save();render();
  }
  const dayBucket=time=>{
    const day=date=>Date.UTC(date.getFullYear(),date.getMonth(),date.getDate());
    const age=(day(new Date())-day(new Date(time)))/86400000;
    return age<=0?'오늘':age===1?'어제':age<7?'최근 7일':age<30?'최근 30일':'이전 대화';
  };
  function moveSessionTo(session,targetRoom,targetId=null,after=false){
    if(!session)return;
    const id=identity(session),prevRoom=roomOf(session),roomChanged=prevRoom!==targetRoom;
    const records=ordered();
    if(roomChanged){
      if(prevRoom?.order)prevRoom.order=prevRoom.order.filter(item=>item!==id);
      if(!prevRoom&&Array.isArray(data.normalOrder))data.normalOrder=data.normalOrder.filter(item=>item!==id);
      assign(session,targetRoom||null);
      if(targetRoom){folded.delete('rooms');folded.delete('room:'+targetRoom.key);persistFolds();}
      else {folded.delete('normal');persistFolds();}
    }else if(!targetRoom&&targetId){
      const fromRec=records.find(r=>r.id===id),toRec=records.find(r=>r.id===targetId);
      if(fromRec&&toRec&&dayBucket(fromRec.time)!==dayBucket(toRec.time)){
        say('일반 작업은 같은 날짜 안에서만 순서를 바꿀 수 있어요. 자유롭게 정렬하려면 고정 업무방으로 옮겨 보세요.');
        return;
      }
    }
    const updated=ordered();
    const rooms=data.rooms.filter(item=>item.pin);
    if(targetRoom){
      const currentIds=sortGroup(updated.filter(rec=>rec.room===targetRoom.key),targetRoom.order).map(rec=>rec.id);
      targetRoom.order=reorderIds(currentIds,id,targetId,after);
    }else {
      const liveSet=new Set(host.sessions().map(identity));
      const currentIds=sortGroup(updated.filter(rec=>liveSet.has(rec.id)&&!rooms.some(item=>item.key===rec.room)),data.normalOrder).map(rec=>rec.id);
      data.normalOrder=reorderIds(currentIds,id,targetId,after);
    }
    syncMainOrder(updated);
    save();render();
    if(roomChanged)say(targetRoom?targetRoom.name+'으로 이동했습니다.':'일반 작업으로 이동했습니다.');
  }
  function decorate(list) {
    const sessions=host.sessions(),session=host.current(),room=roomOf(session);
    const rows=[...list.children].filter(row=>row!==archive);
    const normal=rows.filter(row=>!pinned(sessions.find(item=>item.id===row.dataset.id)));
    const rooms=data.rooms.filter(item=>item.pin);
    const keyNow=session?identity(session):null;
    let changed=false;
    if(keyNow!==lastKey){lastKey=keyNow;if(keyNow)touchRecent(keyNow);if(room?.pin){room.last=keyNow;changed=true;}}
    const statuses=new Map();
    for(const item of sessions){
      const id=identity(item),status=viewStatus(item);statuses.set(id,status);
      const cached=data.archive[id],linked=roomOf(item);
      const title=sensitive(item.title||'')?(linked?.name||'일반 작업'):item.title||shortPath(item.cwd);
      if(!cached||(item.recordPath&&cached.path!==item.recordPath)||cached.title!==title||cached.room!==(linked?.key??null)||cached.time!==item.startedAt||(item.previous||[]).some(prior=>prior.recordPath&&!isDismissed(id+'@'+prior.recordPath)&&!data.archive[id+'@'+prior.recordPath])){remember(item);changed=true;}
      if(!pinned(item))continue;
      if(status==='idle'&&['busy','delegated','waiting'].includes(lastStatus.get(id)))schedule(item);
    }
    lastStatus=statuses;if(changed)save();
    const pending=pendingRoom();tools.hidden=!session;
    pin.hidden=!pending;
    if(session)tools.innerHTML=room?.pin?'<span>'+esc(room.name)+'</span>'+button('handoff','새 세션 인수인계')+button('link','연결 변경'):button('toggle','업무방 고정')+button('link','업무방 연결');
    if(pending){
      pin.textContent=pending.name+' · '+(hasTransfer(pending)?'인수인계 확인':pending.blank?'빈 대화 취소':'연결 취소');
      pin.dataset.wr=hasTransfer(pending)?'ready':pending.blank?'undoBlank':'cancel';
    }
    if(!list)return;
    const area=document.createElement('ul');
    const group=(id,label,count,extra='')=>'<li class="wr-group">'+toggle(id,label,count)+extra+'</li>';
    const records=ordered(),liveById=new Map(sessions.map(item=>[identity(item),item])),liveRows=new Map(sessions.map(item=>[identity(item),rows.find(row=>row.dataset.id===item.id)]));
    const bindSessionDrop=(el,rec,targetRoom)=>{
      el.ondragover=event=>{
        if(drag?.kind!=='session'||drag.id===rec.id)return;
        event.preventDefault();event.dataTransfer.dropEffect='move';
        const rect=el.getBoundingClientRect(),after=event.clientY>rect.top+rect.height/2;
        el.classList.toggle('drop-before',!after);el.classList.toggle('drop-after',after);
      };
      el.ondragleave=()=>el.classList.remove('drop-before','drop-after');
      el.ondrop=event=>{
        if(drag?.kind!=='session'||drag.id===rec.id)return;
        event.preventDefault();
        const rect=el.getBoundingClientRect(),after=event.clientY>rect.top+rect.height/2;
        const moving=drag.session;drag=null;clearDrop(list);
        moveSessionTo(moving,targetRoom,rec.id,after);
      };
    };
    const append=(rec,targetRoom)=>{
      const child=liveRows.get(rec.id),liveSession=liveById.get(rec.id);
      if(child&&liveSession){
        child.classList.add('wr-child');
        child.draggable=true;
        child.ondragstart=event=>{
          drag={kind:'session',session:liveSession,id:rec.id};
          child.classList.add('dragging');
          try{event.dataTransfer.setData('text/plain',liveSession.id);event.dataTransfer.effectAllowed='move';}catch{}
        };
        child.ondragend=()=>{drag=null;clearDrop(list);};
        bindSessionDrop(child,rec,targetRoom);
        area.append(child);
      }else {
        const li=document.createElement('li');li.className='wr-child';li.innerHTML=entry(rec);
        bindSessionDrop(li,rec,targetRoom);
        area.append(li);
      }
    };
    const isWorking=s=>['busy','attention','delegated','waiting'].includes(viewStatus(s));
    const workRank=s=>['attention','waiting'].includes(viewStatus(s))?0:isWorking(s)?1:2;
    let recentChanged=false;
    for(const [id,live] of liveById){if(isWorking(live)){recentTop.set(id,Date.now());recentChanged=true;}}
    for(const id of [...recentTop.keys()]){if(!liveById.has(id)){recentTop.delete(id);recentChanged=true;}}
    const idleRecent=[...recentTop.entries()].filter(([id])=>{const live=liveById.get(id);return live&&!isWorking(live);}).sort((a,b)=>b[1]-a[1]);
    for(const [id] of idleRecent.slice(5)){recentTop.delete(id);recentChanged=true;}
    if(recentChanged)persistRecent();
    const workingRecords=records.filter(rec=>{const live=liveById.get(rec.id);return live&&(isWorking(live)||recentTop.has(rec.id));}).sort((a,b)=>{
      const ra=workRank(liveById.get(a.id)),rb=workRank(liveById.get(b.id));
      return ra!==rb?ra-rb:(recentTop.get(b.id)||0)-(recentTop.get(a.id)||0);
    });
    const hasIdleRecent=workingRecords.some(rec=>!isWorking(liveById.get(rec.id)));
    const liftedIds=!folded.has('working')?new Set(workingRecords.map(rec=>rec.id)):new Set();
    area.innerHTML='';
    if(workingRecords.length){
      area.insertAdjacentHTML('beforeend',group('working','작업 중 · 최근',workingRecords.length,hasIdleRecent?button('clearRecent','내리기'):''));
      if(!folded.has('working'))workingRecords.forEach(rec=>append(rec,rooms.find(r=>r.key===rec.room)||null));
    }
    area.insertAdjacentHTML('beforeend',group('rooms','고정 업무방',rooms.length,button('manage','관리')));
    if(!folded.has('rooms'))for(const item of rooms){
      const groupSessions=members(item),index=data.rooms.indexOf(item);
      const top=groupSessions.find(rec=>['attention','waiting'].includes(viewStatus(rec)))||groupSessions.find(rec=>['busy','delegated'].includes(viewStatus(rec)))||groupSessions.find(rec=>rec.status==='idle')||groupSessions[0];
      const row=document.createElement('li'),id='room:'+item.key,items=sortGroup(records.filter(rec=>rec.room===item.key&&!liftedIds.has(rec.id)),item.order);
      row.className='wr-branch'+(room===item?' current':'');row.draggable=true;row.title=item.path;
      row.innerHTML=toggle(id,item.name,items.length)+(top?'<span class="dot '+viewStatus(top)+'" title="'+esc(statusText(top))+'"></span>':'')+'<button class="wr-add" data-wr="new:'+index+'" aria-label="'+esc(item.name)+' 새 대화" title="새 대화"><svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><path d="M5 12h14M12 5v14"/></svg></button>';
      row.ondragstart=event=>{
        drag={kind:'room',room:item};row.classList.add('dragging');
        try{event.dataTransfer.setData('text/plain',item.name);event.dataTransfer.effectAllowed='move';}catch{}
      };
      row.ondragend=()=>{drag=null;clearDrop(list);};
      row.ondragover=event=>{
        if(!drag)return;
        if(drag.kind==='room'&&drag.room!==item){
          event.preventDefault();event.dataTransfer.dropEffect='move';
          const rect=row.getBoundingClientRect(),after=event.clientY>rect.top+rect.height/2;
          row.classList.toggle('wr-drop-before',!after);row.classList.toggle('wr-drop-after',after);
        }else if(drag.kind==='session'){
          event.preventDefault();event.dataTransfer.dropEffect='move';
          row.classList.add('wr-drop-into');
        }
      };
      row.ondragleave=()=>row.classList.remove('wr-drop-before','wr-drop-after','wr-drop-into');
      row.ondrop=event=>{
        if(!drag)return;
        event.preventDefault();
        if(drag.kind==='room'&&drag.room!==item){
          const rect=row.getBoundingClientRect(),after=event.clientY>rect.top+rect.height/2;
          const moving=drag.room;drag=null;clearDrop(list);
          moveRoom(moving,item,after);
        }else if(drag.kind==='session'){
          const moving=drag.session;drag=null;clearDrop(list);
          moveSessionTo(moving,item,null,false);
        }
      };
      area.append(row);
      if(!folded.has(id)){
        if(hasTransfer(item))area.insertAdjacentHTML('beforeend','<li class="wr-child">'+button('open:'+index,'인수인계 이어가기')+'</li>');
        items.forEach(rec=>append(rec,item));
        if(!items.length){
          const empty=document.createElement('li');empty.className='wr-empty';empty.textContent='＋로 새 대화를 시작하거나 대화를 끌어다 놓으세요.';
          empty.ondragover=event=>{if(drag?.kind==='session'){event.preventDefault();event.dataTransfer.dropEffect='move';empty.classList.add('wr-drop-into');}};
          empty.ondragleave=()=>empty.classList.remove('wr-drop-into');
          empty.ondrop=event=>{if(drag?.kind!=='session')return;event.preventDefault();const moving=drag.session;drag=null;clearDrop(list);moveSessionTo(moving,item,null,false);};
          area.append(empty);
        }
      }
    }
    const regular=sortGroup(records.filter(rec=>liveRows.has(rec.id)&&!liftedIds.has(rec.id)&&!rooms.some(item=>item.key===rec.room)),data.normalOrder);
    const idleCount=idleCandidates(0).length;
    const normalHead=document.createElement('li');normalHead.className='wr-group';normalHead.innerHTML=toggle('normal','일반 작업',regular.length)+(idleCount>=2?button('sweepIdle','대기 정리'):'');
    normalHead.ondragover=event=>{if(drag?.kind==='session'){event.preventDefault();event.dataTransfer.dropEffect='move';normalHead.classList.add('wr-drop-into');}};
    normalHead.ondragleave=()=>normalHead.classList.remove('wr-drop-into');
    normalHead.ondrop=event=>{if(drag?.kind!=='session')return;event.preventDefault();const moving=drag.session;drag=null;clearDrop(list);moveSessionTo(moving,null,null,false);};
    area.append(normalHead);
    if(!folded.has('normal')){
      byDate(regular,'normal',(heading,items)=>{
        area.insertAdjacentHTML('beforeend','<li class="wr-day">'+heading+'</li>');items.forEach(rec=>append(rec,null));
      });
      if(!regular.length){
        const empty=document.createElement('li');empty.className='wr-empty';empty.textContent='일반 작업이 없습니다.';
        empty.ondragover=event=>{if(drag?.kind==='session'){event.preventDefault();event.dataTransfer.dropEffect='move';empty.classList.add('wr-drop-into');}};
        empty.ondragleave=()=>empty.classList.remove('wr-drop-into');
        empty.ondrop=event=>{if(drag?.kind!=='session')return;event.preventDefault();const moving=drag.session;drag=null;clearDrop(list);moveSessionTo(moving,null,null,false);};
        area.append(empty);
      }
    }
    for(const row of rows)if(row.parentNode===list)row.remove();
    list.prepend(...area.children);
    if(!archive.isConnected)list.append(archive);
    drawArchive(records);
  }
  function manage() {
    const session=host.current();
    const idleCount=idleCandidates(0).length;
    const autoRow='<div class="wr-row"><div class="wr-grow"><strong>대기 세션 자동 정리</strong><small>살아 있는 세션이 6개 이상일 때 2시간 넘게 방치된 대기 카드를 자동 종료합니다. 보관함은 최근 200개로 유지됩니다.</small></div>'+button('toggleAutoClean',autoClean?'켜짐':'꺼짐')+(idleCount?button('sweepIdle',`지금 정리(${idleCount})`):'')+'</div>';
    panel('업무방 관리',(session&&!pinned(session)?button('toggle','현재 대화만 고정'):'')+autoRow+'<p>대화에서 업무방 고정 또는 업무방 연결을 선택하세요. 같은 폴더의 다른 대화는 자동으로 묶이지 않습니다.</p>'+data.rooms.map((room,index)=>!visibleRoom(room)?'':'<div class="wr-row"><div class="wr-grow">'+esc(room.name)+'<small>'+esc(room.path)+'</small></div>'+button('rename:'+index,'이름 변경')+button('pin:'+index,room.pin?'고정 해제':'다시 고정')+'</div>').join(''));
  }
  async function record(id){
    const session=known(id),entry=data.archive[id];
    if(session){close();select(session.id);return;}
    if(!entry?.path)return say('아직 기록 파일을 확인할 수 없습니다.');
    const delBtn=button('remove:'+id,'삭제','wr-link wr-danger');
    panel('기록 불러오는 중','',id,null,delBtn);
    const result=await api('GET','/api/transcript-preview?'+new URLSearchParams({path:entry.path,agent:entry.agent}));
    if(activePanel!==id)return;
    panel(entry.title,result.items.filter(item=>['user','assistant'].includes(item.kind)).map(item=>'<h3>'+(item.kind==='user'?'나':esc(entry.agent))+'</h3><div class="wr-grow">'+esc(item.text)+'</div>').join(''),id,null,delBtn);
  }
  function removeRecord(id){
    if(!id)return;
    if(known(id))return say('열려 있는 대화는 상단 ✕ 버튼으로 닫아 주세요.');
    dismissRecord(data,id);
    if(activePanel===id)close();
    save();render();
    say('이전 대화를 목록에서 지웠습니다.');
  }
  function link(session){
    if(!session)return;
    panel('업무방 연결','<p>대화만 연결하고 실행 폴더는 그대로 둡니다.</p><input type="search" class="wr-search" aria-label="업무방 검색" placeholder="업무방 이름 또는 폴더 검색"><div></div>'+ (roomOf(session)?button('assign:-1','일반 작업으로 분리'):''),'link',session);
    const field=drawer.querySelector('input');
    field.oninput=()=>{
      const term=field.value.trim().toLowerCase();
      field.nextElementSibling.innerHTML=data.rooms.map((item,index)=>item.pin&&(item.name+' '+item.path).toLowerCase().includes(term)?button('assign:'+index,esc(item.name)+(roomOf(session)===item?' · 현재 연결':'')+'<small>'+esc(item.path)+'</small>','wr-choice'):'').join('')||'<p>일치하는 고정 업무방이 없습니다.</p>';
    };
    field.oninput();field.focus();
  }
  function transferText(room){
    if(room?.ready?.custom)return room.ready.custom;
    const parts=['이전 주제: '+room.ready.subject];
    if(room.summary)parts.push('[인수인계 요약]\n'+room.summary);
    if(room.ready.recent)parts.push(room.ready.recent);
    const notes=context(room);
    if(notes)parts.push('[주요 결정 사항]\n'+notes);
    return parts.join('\n\n');
  }
  function review(room){
    if(!room?.ready)return;
    const idx=data.rooms.indexOf(room);
    panel('인수인계 브리핑 확인 · 편집','<p>새 세션 첫 요청에 함께 전달될 구조화 인수인계 내용입니다. 필요한 내용을 직접 수정·추가할 수 있습니다.</p><textarea class="wr-edit" aria-label="인수인계 내용"></textarea><div class="wr-flex">'+button('discard:'+idx,'인수인계 취소','wr-link wr-danger')+'<span class="wr-flex">'+button('saveReady:'+idx,'수정 저장')+'</span></div>','review',room);
    const area=drawer.querySelector('textarea');
    area.value=transferText(room);
    area.focus();
  }
  async function manualHandoff(session){
    const room=roomOf(session);
    if(!session||!room?.pin)return say('고정 업무방에 연결된 대화에서만 인수인계할 수 있습니다.');
    if(host.dirty())return say('작성 중인 입력이나 첨부를 먼저 정리해 주세요.');
    say('대화 기록에서 인수인계 브리핑을 정리하는 중…');
    let recent='';
    try {
      const result=await api('GET','/api/sessions/'+session.id+'/transcript');
      const items=result.items||[];
      const notes=room.notes.slice();
      for(const rep of items.filter(it=>it.kind==='assistant'&&it.text).slice(-6))absorb(room,rep.text);
      if(room.lockNotes)room.notes=notes;
      recent=buildHandoff(items);
    }catch{}
    const id=identity(session);
    const subject=sensitive(session.title||'')?room.name:(session.title||room.name).slice(0,140);
    room.ready={source:id,path:session.cwd,subject,agent:session.agent,model:session.model,effort:session.effort,recent};
    if(!save()){delete room.ready;return;}
    start(room,room.ready);
    review(room);
  }
  const idle=session=>session&&session.status==='idle'&&viewStatus(session)==='idle'&&!session.prompt;
  function prepare(session,room,auto,recent=''){
    const id=identity(session);
    if(!idle(session)||hasTransfer(room)||!room.pin||roomOf(session)!==room)return false;
    const subject=sensitive(session.title||'')?room.name:(session.title||room.name).slice(0,140);
    room.ready={source:id,path:session.cwd,subject,agent:session.agent,model:session.model,effort:session.effort,recent:recent||''};
    if(!save()){delete room.ready;return false;}
    if(host.current()===session&&!host.dirty()&&drawer.hidden&&document.hasFocus())start(room,room.ready);
    else {render();say(room.name+' · 구조화 인수인계를 준비했습니다.');}
    return true;
  }
  function schedule(session){
    const id=identity(session),atStart=roomOf(session)?.key;clearTimeout(queued.get(id));
    queued.set(id,setTimeout(async()=>{
      queued.delete(id);
      try {
        if(!idle(known(id))||!pinned(known(id)))return;
        const result=await api('GET','/api/sessions/'+session.id+'/transcript');
        const live=known(id),room=roomOf(live);if(!idle(live)||!room?.pin||room.key!==atStart||result.pending)return;
        const items=result.items||[],lastUser=items.findLastIndex(item=>item.kind==='user');
        const replies=items.slice(lastUser+1).filter(item=>item.kind==='assistant'&&item.text);
        if(!replies.length||lastUser<0)return;
        const stamp=String(replies.at(-1).t)+':'+items.length;
        if(data.seen[id]===stamp)return;
        const notes=room.notes.slice();
        for(const reply of replies)absorb(room,reply.text);
        if(room.lockNotes)room.notes=notes;
        data.seen[id]=stamp;remember(live);save();render();
        if(threshold(result.meta)&&!items.slice(lastUser+1).some(item=>item.kind==='compact'))prepare(live,room,true,fallbackSummary(items));
      }catch{say('기록을 확인할 수 없어 기존 대화를 유지합니다.');}
    },1800));
  }
  function before(session,text){
    if(session||text.startsWith('/'))return text;
    const room=pendingRoom();
    if(!hasTransfer(room)||room.blank)return text;
    return text+'\n\n[업무방 인수인계 브리핑 · 이전 세션의 작업 맥락입니다. 중복 작업 없이 이어서 진행하세요]\n'+transferText(room)+'\n[인수인계 브리핑 끝]';
  }
  function sent(session,typed,created,roomKey){
    touchRecent(identity(session));
    if(created){
      const target=data.rooms.find(item=>item.pin&&item.key===roomKey);
      if(!target)return;
      assign(session,target);
    }
    const room=roomOf(session);if(!room?.pin)return;
    remember(session);room.last=identity(session);
    if(!created&&room.ready?.source===room.last)delete room.ready;
    if(created){delete room.ready;delete room.blank;}
    const notes=room.notes.slice();absorb(room,typed);if(room.lockNotes)room.notes=notes;
    save();render();
  }
  async function click(action){
    const [kind,...args]=action.split(':'),id=args.join(':'),index=Number(args[0]),room=data.rooms[index],session=host.current();
    switch(kind){
      case 'close':return close();
      case 'clearRecent':recentTop.clear();persistRecent();return render();
      case 'sweepIdle':return sweepIdle(true);
      case 'toggleAutoClean':setAutoClean(!autoClean);say(autoClean?'대기 세션 자동 정리를 켰습니다.':'대기 세션 자동 정리를 껐습니다.');return manage();
      case 'toggle':return nameRoom(session);
      case 'manage':return manage();
      case 'rename':return nameRoom(null,room);
      case 'pin':room.pin=!room.pin;save();render();return manage();
      case 'fold':{
        if(folded.has(id))folded.delete(id);else folded.add(id);
        persistFolds();render();
        [...$('#session-list').querySelectorAll('[data-wr]')].find(element=>element.dataset.wr===action)?.focus({preventScroll:true});return;
      }
      case 'open':return open(room);
      case 'record':return record(id);
      case 'remove':return removeRecord(id);
      case 'link':return link(session);
      case 'change':return link(known(id));
      case 'assign':{
        if(activePanel!=='link')return;
        assign(panelRoom,room);
        save();close();return render();
      }
      case 'ready':return review(pendingRoom());
      case 'handoff':return manualHandoff(session);
      case 'saveReady':{
        if(!room?.ready)return close();
        const edited=drawer.querySelector('textarea')?.value?.trim()||'';
        if(edited&&sensitive(edited))return say('비밀번호나 API 키 같은 민감 정보는 제거한 뒤 저장하세요.');
        if(edited)room.ready.custom=edited;else delete room.ready.custom;
        save();close();render();say('인수인계 브리핑을 저장했습니다.');return;
      }
      case 'undoBlank':delete pendingRoom().blank;delete host.folder().workroom;save();return render();
      case 'cancel':delete host.folder().workroom;return render();
      case 'discard':delete room.ready;delete host.folder().workroom;save();close();return render();
      case 'new':{
        if(host.dirty())return say('작성 중인 내용이 있습니다.');
        folded.delete('rooms');folded.delete('room:'+room.key);persistFolds();
        if(hasTransfer(room))return start(room,room.ready);
        room.blank=true;save();return start(room,null);
      }
    }
  }
  document.addEventListener('click',event=>{
    const element=event.target.closest('[data-wr]');
    if(element&&[pin,tools,drawer,$('#session-list')].some(parent=>parent.contains(element))){click(element.dataset.wr).catch(error=>say(error.message));}
    else if(!drawer.contains(event.target))close();
  });
  document.addEventListener('keydown',event=>{if(!drawer.hidden&&event.key==='Escape'){event.stopImmediatePropagation();close();}},true);
  window.addEventListener('storage',event=>{if(event.key===key){data=read();close();render();}});
  return {decorate,before,sent,escape:()=>{if(drawer.hidden)return false;close();return true;}};
}
if(typeof module!=='undefined'&&module.exports)module.exports=createWorkrooms();
