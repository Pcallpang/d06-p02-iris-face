'use strict';
const fs=require('node:fs');
const path=require('node:path');
const vm=require('node:vm');
const crypto=require('node:crypto');
const root=path.resolve(__dirname,'../../..');
const face=path.join(root,'_agent/shared/tools/face');
const target=path.join(face,'app/main.js');
const marker='IRIS_WORKROOMS_V1';
const digest=source=>crypto.createHash('sha256').update(source).digest('hex');
function build(source){
  const newline=source.includes('\r\n')?'\r\n':'\n';
  if(source.includes(marker))throw Error('이미 설치된 파일입니다.');
  let result=source;
  function replace(anchor,change){
    if(result.split(anchor).length!==2)throw Error('공식 버전의 연결 위치가 달라 설치를 중단했습니다: '+anchor);
    result=result.replace(anchor,()=>change.replace(/\r?\n/g,newline));
  }
  const code=fs.readFileSync(path.join(__dirname,'workrooms.js'),'utf8').split("\nif(typeof module")[0];
  const adapter=`
  const IRIS_WORKROOMS_V1 = (()=>{
    try {return createWorkrooms({$,esc,api,shortPath,select,render,statusText,viewStatus,
      sessions:()=>sessions,current:cur,folder:()=>folder,dirty:()=>Boolean($('#composer-text').value.trim()||attachments.length||$('#btn-send').disabled||setupMode==='switch'),
      home:(path,agent,model,effort,roomKey)=>{
        folder={path,rel:relOf(path),name:shortPath(path)};
        if(agent&&AGENTS?.[agent]&&!agentOff()[agent]){
          sel.agent=agent;
          if(AGENTS[agent].models.some(entry=>entry.id===model))sel.model[agent]=model;
          if(AGENTS[agent].efforts.includes(effort))sel.effort[agent]=effort;
        }
        goHome(roomKey);
      }
    });}catch(error){console.error('업무방 초기화 실패',error);return null;}
  })();`;
  replace("Transcript.mount($('#chat'));", "Transcript.mount($('#chat'));\n"+code+'\n'+adapter);
  replace('function goHome() { current = null;', "function goHome(roomKey) { if(folder)folder.workroom=typeof roomKey==='string'?roomKey:null; current = null;");
  replace('function select(id) { current = id;', 'function select(id) { if(folder)delete folder.workroom; current = id;');
  replace("if (!renaming) { list.innerHTML = '';", "if (!renaming) { for(const child of [...list.children])if(child.id!=='wr-archive')child.remove();");
  replace("    $('#rail-count').textContent = sessions.length", "    if (!renaming) IRIS_WORKROOMS_V1?.decorate(list);\n    $('#rail-count').textContent = sessions.length");
  replace('const text = withAttachments(typed); if (!text.trim()) return;', 'const roomKey = folder?.workroom; const originalText = withAttachments(typed); if (!originalText.trim()) return;\n    const text = IRIS_WORKROOMS_V1?.before(cur(),originalText) ?? originalText;');
  replace('if (cur()?.id === s.id) Transcript.pend(text);', 'IRIS_WORKROOMS_V1?.sent(s,typed,false);\n        if (cur()?.id === s.id) Transcript.pend(text);');
  replace('        Transcript.prime(text);', '        IRIS_WORKROOMS_V1?.sent(rec,typed,true,roomKey);\n        Transcript.prime(text);');
  replace("  function onEscape() {", "  function onEscape() {\n    if (IRIS_WORKROOMS_V1?.escape()) return;");
  replace(
    "      list: () => list.slice(),",
    "      browsing: () => idx !== -1,\n      list: () => list.slice(),"
  );
  replace(
    "  ta.addEventListener('input', () => History.reset());",
    "  ta.addEventListener('input', () => History.reset());\n  ta.addEventListener('mousedown', () => History.reset());"
  );
  replace(
    "    if (e.key === 'ArrowUp' && !e.altKey && !e.ctrlKey && !e.shiftKey) { if (ta.value.slice(0, ta.selectionStart).includes('\\n')) return; if (History.up()) e.preventDefault(); return; }",
    "    if (['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(e.key)) { History.reset(); return; }\n    if (e.key === 'ArrowUp' && e.altKey && !e.ctrlKey && !e.shiftKey) { if (History.up()) e.preventDefault(); return; }\n    if (e.key === 'ArrowUp' && !e.altKey && !e.ctrlKey && !e.shiftKey) { if (ta.value !== '' && !History.browsing()) return; if (History.up()) e.preventDefault(); return; }"
  );
  replace(
    "    if (e.key === 'ArrowDown' && !e.altKey && !e.ctrlKey && !e.shiftKey) { if (ta.value.slice(ta.selectionEnd).includes('\\n')) return; if (History.down()) e.preventDefault(); return; }",
    "    if (e.key === 'ArrowDown' && e.altKey && !e.ctrlKey && !e.shiftKey) { if (History.down()) e.preventDefault(); return; }\n    if (e.key === 'ArrowDown' && !e.altKey && !e.ctrlKey && !e.shiftKey) { if (!History.browsing()) return; if (History.down()) e.preventDefault(); return; }"
  );
  replace("    el.textContent = pct == null ? `입력 ${fmtK(u.in)}` : `컨텍스트 ${pct}%`;", `    if (pct == null || !Number.isFinite(pct)) {
      el.textContent = '입력 ' + fmtK(u.in);
    } else {
      const label = document.createElement('span');
      label.className = 'ctx-label';
      label.textContent = '컨텍스트';
      const bar = document.createElement('span');
      bar.className = 'ctx-meter';
      bar.setAttribute('role', 'meter');
      bar.setAttribute('aria-label', '컨텍스트 사용률');
      bar.setAttribute('aria-valuemin', '0');
      bar.setAttribute('aria-valuemax', '100');
      bar.setAttribute('aria-valuenow', String(pct));
      bar.style.setProperty('--filled', pct + '%');
      el.replaceChildren(label, bar, pct + '%');
    }`);
  new vm.Script(result);
  return result;
}
function install(mode){
  if(!fs.existsSync(path.join(root,'soul-state.json')))throw Error('아이리스 루트 확인 실패');
  const source=fs.readFileSync(target,'utf8');
  let base=source;
  if(source.includes(marker)){
    const receipt=path.join(__dirname,'설치기록-'+digest(source)+'.json');
    if(!fs.existsSync(receipt))throw Error('설치 이후 파일이 변경되어 원본을 보존합니다.');
    const hash=JSON.parse(fs.readFileSync(receipt,'utf8')).base;
    if(!/^[a-f0-9]{64}$/.test(hash))throw Error('백업 식별자 오류');
    base=fs.readFileSync(path.join(__dirname,'화면원본-'+hash+'.bak'),'utf8');
    if(digest(base)!==hash)throw Error('백업이 원본과 다릅니다.');
  }
  const output=mode==='restore'?base:build(base);
  if(output===source)return console.log('이미 적용된 상태입니다.');
  if(mode==='check')return console.log('연결 위치와 문법 확인 완료');
  if(!['install','restore'].includes(mode))throw Error('check / install / restore 중 하나가 필요합니다.');
  const backup=path.join(__dirname,'화면원본-'+digest(base)+'.bak');
  if(!fs.existsSync(backup))fs.writeFileSync(backup,base,{flag:'wx'});
  if(fs.readFileSync(backup,'utf8')!==base)throw Error('백업 검증 실패');
  const receipt=path.join(__dirname,'설치기록-'+digest(output)+'.json');
  if(mode==='install'&&!fs.existsSync(receipt))fs.writeFileSync(receipt,JSON.stringify({base:digest(base),version:JSON.parse(fs.readFileSync(path.join(face,'package.json'),'utf8')).version}),{flag:'wx'});
  if(fs.readFileSync(target,'utf8')!==source)throw Error('설치 도중 파일 변경 감지');
  const temp=path.join(path.dirname(target),'.workroom-'+crypto.randomUUID()+'.tmp');
  fs.writeFileSync(temp,output,{flag:'wx'});
  fs.renameSync(temp,target);
  if(fs.readFileSync(target,'utf8')!==output)throw Error('저장 검증 실패');
  console.log(mode==='restore'?'원본 복구 완료':'업무방 설치 완료');
}
module.exports={build};
if(require.main===module)install(process.argv[2]);
