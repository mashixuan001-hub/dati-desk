
/* ============================================================
   状态
============================================================ */
const S = {
  cfg: {subjects:[], urgencies:[], teachers:[]},
  identity: {role:'submitter', name:'发题人', teacherId:null},
  draft: [],
  students: [],
  form: {subject:'', urgency:'普通'},
  view: 'upload',
  prevView: 'upload',
  poolFilter: '全部',
  mineFilter: 'open',
  stats: null,
  submitting: false
};

const $ = s => document.querySelector(s);
const $$ = s => Array.from(document.querySelectorAll(s));
const esc = s => String(s == null ? '' : s).replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));

/* ============================================================
   工具
============================================================ */
async function api(path, body){
  const opt = body === undefined ? {} : {
    method:'POST', headers:{'Content-Type':'application/json'}, body: JSON.stringify(body)
  };
  let r, text;
  try { r = await fetch(path, opt); text = await r.text(); }
  catch(e){ throw new Error('连不上服务，请确认启动窗口还开着'); }
  let j;
  try { j = JSON.parse(text); } catch(e){ throw new Error('返回格式异常'); }
  if(!r.ok || j.error) throw new Error(j.error || ('请求失败 ' + r.status));
  return j;
}

function toast(msg, err){
  const t = $('#toast');
  t.textContent = msg;
  t.className = 'toast on' + (err ? ' err' : '');
  clearTimeout(t._tm);
  t._tm = setTimeout(()=>{ t.className = 'toast'; }, 2400);
}

function shortTime(s){
  if(!s) return '';
  const m = String(s).match(/^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})/);
  if(!m) return s;
  const sameYear = Number(m[1]) === new Date().getFullYear();
  return (sameYear ? '' : m[1].slice(2)+'-') + m[2] + '-' + m[3] + ' ' + m[4] + ':' + m[5];
}

function saveIdentity(){ localStorage.setItem('dd_identity', JSON.stringify(S.identity)); }

function loadIdentity(){
  try {
    const raw = localStorage.getItem('dd_identity');
    if(raw) S.identity = JSON.parse(raw);
  } catch(e){}
  if(!S.identity || !S.identity.role){
    S.identity = {role:'submitter', name:'发题人', teacherId:null};
  }
}

function isTeacher(){ return S.identity && S.identity.role === 'teacher' && !!S.identity.teacherId; }

function renderIdentity(){
  const btn = $('#identBtn');
  if(isTeacher()){
    btn.classList.remove('submitter');
    $('#identText').textContent = S.identity.name + ' 老师';
  } else {
    btn.classList.add('submitter');
    $('#identText').textContent = S.identity.name || '发题人';
  }
}

/* ============================================================
   图片压缩
============================================================ */
function fileToDataURL(file, maxSide = 1500, quality = 0.82){
  return new Promise((resolve, reject)=>{
    if(!file.type.startsWith('image/')) return reject(new Error('不是图片'));
    const url = URL.createObjectURL(file);
    const img = new Image();
    img.onload = ()=>{
      const w = img.naturalWidth, h = img.naturalHeight;
      const scale = Math.min(1, maxSide / Math.max(w, h));
      const c = document.createElement('canvas');
      c.width = Math.round(w * scale); c.height = Math.round(h * scale);
      const ctx = c.getContext('2d');
      ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, c.width, c.height);
      ctx.drawImage(img, 0, 0, c.width, c.height);
      URL.revokeObjectURL(url);
      resolve(c.toDataURL('image/jpeg', quality));
    };
    img.onerror = ()=>{ URL.revokeObjectURL(url); reject(new Error('图片读取失败')); };
    img.src = url;
  });
}

async function addFiles(files){
  const list = Array.from(files || []).filter(f => f.type.startsWith('image/'));
  if(!list.length) return;
  if(S.draft.length + list.length > 30) toast('一张单最多 30 张，多出的请分单提交', true);
  for(const f of list.slice(0, 30 - S.draft.length)){
    try { S.draft.push(await fileToDataURL(f)); renderThumbs(); }
    catch(e){ toast('有图片读取失败，已跳过', true); }
  }
  $('#dropText').textContent = S.draft.length ? `已选 ${S.draft.length} 张，可继续添加` : '点这里批量上传题目';
}

function renderThumbs(){
  const box = $('#thumbs');
  box.innerHTML = S.draft.map((src, i)=>`
    <div class="thumb">
      <img src="${src}" alt="">
      <button class="x" data-i="${i}">✕</button>
      <span class="idx">${i+1}</span>
    </div>`).join('');
  box.querySelectorAll('.x').forEach(b=>{
    b.onclick = ()=>{
      S.draft.splice(Number(b.dataset.i), 1);
      renderThumbs();
      $('#dropText').textContent = S.draft.length ? `已选 ${S.draft.length} 张，可继续添加` : '点这里批量上传题目';
    };
  });
}

/* ============================================================
   发题页
============================================================ */
/* 把群里的一段话拆成 学生 / 科目 / 紧急程度 / 题目内容 */
function parseGroupMessage(raw){
  let text = String(raw || '').replace(/\r/g, ' ')
    .replace(/[@＠]\S+/g, ' ')
    .replace(/https?:\/\/\S+/g, ' ')
    .replace(/\s+/g, ' ').trim();
  if(!text) return null;

  const subjects = (S.cfg.subjects && S.cfg.subjects.length)
    ? S.cfg.subjects : ['语文','数学','英语','物理','化学','政治','历史'];
  let subject = '';
  for(const s of subjects){ if(text.includes(s)){ subject = s; break; } }
  if(!subject && text.includes('英文')) subject = '英语';

  let urgency = '普通';
  if(/紧急|马上|立刻|现在就要|特别急|很急/.test(text)) urgency = '紧急';
  else if(/较急|急/.test(text)) urgency = '较急';

  let student = '';
  const names = (S.students || []).slice().sort((a, b)=> b.length - a.length);
  for(const n of names){ if(n && text.includes(n)){ student = n; break; } }
  if(!student){
    const m = text.match(/(?:学生|学生姓名)\s*[:：]?\s*([\u4e00-\u9fa5]{2,4})/)
      || text.match(/([\u4e00-\u9fa5]{2,4})(?:同学|家长)/)
      || text.match(/(?:\d{1,2}(?:\.\d)?班)\s*([\u4e00-\u9fa5]{2,4})/);
    if(m) student = m[1];
  }
  if(!student){
    /* 兜底：这段里最像人名的那个词（2～4 个汉字、不是老师/题目之类的词） */
    const stop = new Set(['老师','同学','家长','题目','这道','这个','那个','学生','麻烦','看看',
      '不会','求','谢谢','帮忙','帮','问题','一下','请问','辛苦','现在','今天','明天','可以',
      '能','讲','讲讲','答案是','作业','练习','试卷','错题','帮我']);
    const toks = text.split(/\s+/).filter(Boolean);
    for(const t of toks){
      const w = t.replace(/[^\u4e00-\u9fa5]/g, '');
      if(w.length < 2 || w.length > 4) continue;
      if(stop.has(w)) continue;
      if(subjects.some(s=> w.includes(s))) continue;
      if(/紧急|较急|普通/.test(w)) continue;
      if(/^(班|年级|第|的)/.test(w)) continue;
      student = w; break;
    }
  }

  let remark = text;
  if(student) remark = remark.split(student).join(' ');
  if(subject) remark = remark.split(subject).join(' ');
  remark = remark
    .replace(/紧急|较急|普通|马上|立刻|现在就要|特别急|很急|急/g, ' ')
    .replace(/[，,、。；;:：!！?？\s]+/g, ' ').trim();
  if(remark.length > 300) remark = remark.slice(0, 300);
  if(!remark) remark = text.slice(0, 300);

  return {student, subject, urgency, remark};
}

function applyParsedMessage(p){
  if(!p) return;
  if(p.student) $('#fStudent').value = p.student;
  if(p.subject) S.form.subject = p.subject;
  S.form.urgency = p.urgency || '普通';
  renderFormChips();
  if(p.remark) $('#fRemark').value = p.remark;

  const got = [];
  got.push(p.student ? ('学生 ' + p.student) : '学生没认出来，补一下');
  got.push(p.subject ? ('科目 ' + p.subject) : '科目没认出来，选一下');
  got.push('紧急 ' + S.form.urgency);
  const hint = $('#parseHint');
  hint.textContent = '识别好了：' + got.join(' · ') + '；题目内容已填到备注，确认没问题就提交。';
  hint.style.background = '#eaf0ff';
  hint.style.color = '#2a55c0';
  $('#fStudent').scrollIntoView({ behavior:'smooth', block:'center' });
}

function renderFormChips(){
  $('#subjectChips').innerHTML = S.cfg.subjects.map(s=>
    `<button class="chip ${S.form.subject===s?'on':''}" data-s="${esc(s)}">${esc(s)}</button>`).join('');
  $('#subjectChips').querySelectorAll('.chip').forEach(c=>{
    c.onclick = ()=>{ S.form.subject = c.dataset.s; renderFormChips(); };
  });

  $('#urgencyChips').innerHTML = (S.cfg.urgencies || ['普通','较急','紧急']).map(u=>{
    const cls = u === '紧急' ? 'urgent' : (u === '较急' ? 'mid' : '');
    return `<button class="chip ${cls} ${S.form.urgency===u?'on':''}" data-u="${esc(u)}">${esc(u)}</button>`;
  }).join('');
  $('#urgencyChips').querySelectorAll('.chip').forEach(c=>{
    c.onclick = ()=>{ S.form.urgency = c.dataset.u; renderFormChips(); };
  });
}

async function submitTicket(){
  if(S.submitting) return;
  const student = $('#fStudent').value.trim();
  const remark = $('#fRemark').value.trim();
  if(!student) return toast('先填学生姓名', true);
  if(!S.form.subject) return toast('选一下科目', true);
  if(!S.draft.length && !remark) return toast('传一张题目图片，或在备注里写一句题目内容', true);

  S.submitting = true;
  const btn = $('#btnSubmit');
  btn.disabled = true; btn.textContent = '正在上传…';
  try {
    const res = await api('/api/tickets', {
      student,
      subject: S.form.subject,
      urgency: S.form.urgency,
      remark,
      submitter: '',
      images: S.draft
    });
    toast('已生成答疑单 ' + res.code);
    S.draft = []; renderThumbs();
    $('#fRemark').value = '';
    $('#dropText').textContent = '点这里批量上传题目';
    $('#fileAlbum').value = ''; $('#fileCamera').value = '';
    loadStudents();
    refreshBadges();
  } catch(e){
    toast(e.message, true);
  } finally {
    S.submitting = false;
    btn.disabled = false; btn.textContent = '提交答疑单';
  }
}

async function loadStudents(){
  try {
    const r = await api('/api/students');
    S.students = (r.names || []).filter(Boolean);
    $('#studentList').innerHTML = S.students.map(n=>`<option value="${esc(n)}">`).join('');
  } catch(e){}
}

/* ============================================================
   卡片
============================================================ */
function stTextOf(st){
  return {pending:'待认领', claimed:'答疑中', review:'待确认', done:'已完成'}[st] || st;
}

function ticketCard(t, mode){
  const stText = stTextOf(t.status);
  const mine = isTeacher() && t.teacher_id === S.identity.teacherId;
  const imgs = (t.images || []).slice(0, 6);

  let acts = '';
  if(mode === 'pool'){
    acts = t.status === 'pending'
      ? `<button class="btn primary small" style="flex:1" data-claim="${t.id}">认领这一单</button>`
      : `<button class="btn ghost small" style="flex:1" data-open="${t.id}">查看</button>`;
  } else {
    acts = `<button class="btn ghost small" style="flex:1" data-open="${t.id}">查看题目</button>`;
    if(t.status === 'claimed' && mine){
      acts += `<button class="btn green small" style="flex:1" data-open="${t.id}">去完成</button>`;
    }
    if(t.status === 'review' && !isTeacher()){
      acts += `<button class="btn green small" style="flex:1" data-confirm="${t.id}">确认完成</button>`;
    }
    if(t.status === 'review' && isTeacher()){
      acts += `<button class="btn ghost small" style="flex:1" data-open="${t.id}">已交回·看详情</button>`;
    }
  }

  return `
  <div class="tcard ${t.status==='done'?'done':''} ${t.status==='review'?'review':''}">
    <div class="trow1">
      <span class="tag subject">${esc(t.subject)}</span>
      <span class="tag u-${esc(t.urgency)}">${esc(t.urgency)}</span>
      <span class="tag s-${t.status}">${stText}</span>
      <span class="code">${esc(t.code)}</span>
    </div>
    <div class="student">${esc(t.student)}</div>
    ${t.remark ? `<div class="remark">${esc(t.remark)}</div>` : ''}
    ${imgs.length ? `<div class="strip">${imgs.map((f,i)=>
        `<img src="/uploads/${esc(f)}" alt="题目${i+1}" loading="lazy" data-open="${t.id}">`).join('')}
        ${t.q_count > 6 ? `<div style="align-self:center;font-size:12px;color:#6b7686;flex:none">共 ${t.q_count} 张</div>`:''}
      </div>` : ''}
    <div class="meta">
      <span>提交 ${shortTime(t.created_at)}</span>
      ${t.teacher_name ? `<span>${esc(t.teacher_name)}</span>` : ''}
      ${t.finished_at ? `<span>交回 ${shortTime(t.finished_at)}</span>` : ''}
      ${t.confirmed_at ? `<span>确认 ${shortTime(t.confirmed_at)}</span>` : ''}
      ${t.submitter ? `<span>发题 ${esc(t.submitter)}</span>` : ''}
    </div>
    <div class="acts">${acts}</div>
  </div>`;
}

function bindCards(root){
  root.querySelectorAll('[data-claim]').forEach(b=>{
    b.onclick = ()=> claimTicket(Number(b.dataset.claim));
  });
  root.querySelectorAll('[data-confirm]').forEach(b=>{
    b.onclick = ()=> confirmTicket(Number(b.dataset.confirm));
  });
  root.querySelectorAll('[data-open]').forEach(b=>{
    b.onclick = (e)=>{ e.stopPropagation(); openTicket(Number(b.dataset.open)); };
  });
}

/* ============================================================
   待认领
============================================================ */
function renderPoolFilter(){
  const items = ['全部'].concat(S.cfg.subjects);
  $('#poolFilter').innerHTML = items.map(s=>
    `<button class="chip ${S.poolFilter===s?'on':''}" data-s="${esc(s)}">${esc(s)}</button>`).join('');
  $('#poolFilter').querySelectorAll('.chip').forEach(c=>{
    c.onclick = ()=>{ S.poolFilter = c.dataset.s; renderPoolFilter(); loadPool(); };
  });
}

async function loadPool(){
  const box = $('#poolList');
  try {
    const r = await api('/api/tickets?status=pending');
    let list = r.tickets || [];
    if(S.poolFilter !== '全部') list = list.filter(t => t.subject === S.poolFilter);
    if(isTeacher() && (S.identity.subjects || []).length){
      list.sort((a,b)=> (S.identity.subjects.includes(b.subject)?1:0) - (S.identity.subjects.includes(a.subject)?1:0));
    }
    $('#poolCount').textContent = `共 ${list.length} 张`;
    if(!list.length){
      box.innerHTML = `<div class="empty"><div class="icon">✓</div><div class="t">暂时没有待认领的题</div></div>`;
      return;
    }
    box.innerHTML = list.map(t=>ticketCard(t, 'pool')).join('');
    bindCards(box);
  } catch(e){
    box.innerHTML = `<div class="empty"><div class="t">${esc(e.message)}</div></div>`;
  }
}

async function claimTicket(id){
  if(!isTeacher()){ toast('先选一下你是哪位老师', true); return setView('ident'); }
  const btn = document.querySelector(`[data-claim="${id}"]`);
  if(btn){ btn.disabled = true; btn.textContent = '认领中…'; }
  try {
    await api('/api/tickets/claim', {id, teacher_id: S.identity.teacherId});
    toast('已认领，去"我的"查看');
    await Promise.all([loadPool(), refreshBadges()]);
  } catch(e){
    toast(e.message, true);
    if(btn){ btn.disabled = false; btn.textContent = '认领这一单'; }
  }
}

/* ============================================================
   出题人确认（老师交回后，出题人点才算真正完成）
============================================================ */
async function confirmTicket(id){
  const btn = document.querySelector(`[data-confirm="${id}"]`);
  if(btn){ btn.disabled = true; btn.textContent = '确认中…'; }
  try {
    await api('/api/tickets/confirm', {id});
    toast('已确认完成，这一单正式结单');
    await afterChange();
    if(S.view === 'detail' && S.detailId === id) openTicket(id);
  } catch(e){
    toast(e.message, true);
    if(btn){ btn.disabled = false; btn.textContent = '确认完成'; }
  }
}

async function rejectTicket(id, back){
  const tip = back === 'pool' ? '确定退回公共池，让别的老师重新接？' : '确定退回给这位老师重讲？';
  if(!window.confirm(tip)) return;
  try {
    await api('/api/tickets/reject', {id, back});
    toast(back === 'pool' ? '已退回公共池' : '已退回给老师');
    await afterChange();
    if(S.view === 'detail' && S.detailId === id) openTicket(id);
  } catch(e){ toast(e.message, true); }
}

async function afterChange(){
  await refreshBadges();
  if(S.view === 'mine') await loadMine();
  if(S.view === 'pool') await loadPool();
  if(S.view === 'stats') await loadStats();
}

/* ============================================================
   我的
============================================================ */
function renderMineFilter(){
  const opts = isTeacher()
    ? [['open','手头未完成'],['review','已交回待确认'],['done','我已完成'],['all','全部']]
    : [['review','待我确认'],['open','未完成'],['done','已完成'],['all','全部']];
  $('#mineFilter').innerHTML = opts.map(([k,label])=>
    `<button class="chip ${S.mineFilter===k?'on':''}" data-k="${k}">${label}</button>`).join('');
  $('#mineFilter').querySelectorAll('.chip').forEach(c=>{
    c.onclick = ()=>{ S.mineFilter = c.dataset.k; renderMineFilter(); loadMine(); };
  });
}

async function loadMine(){
  const box = $('#mineList');
  const teacherMode = isTeacher();
  $('#mineTitle').textContent = teacherMode ? '我领的答疑单' : '全部答疑单';
  $('#mineHint').textContent = teacherMode ? (S.identity.name + ' 老师') : '发题人视角';

  try {
    let list = [];
    if(teacherMode){
      const q = S.mineFilter === 'all' ? 'all'
        : (S.mineFilter === 'done' ? 'done' : (S.mineFilter === 'review' ? 'review' : 'claimed'));
      const r = await api(`/api/tickets?status=${q}&teacher=${S.identity.teacherId}`);
      list = r.tickets || [];
    } else {
      const q = S.mineFilter === 'all' ? 'all'
        : (S.mineFilter === 'done' ? 'done' : (S.mineFilter === 'review' ? 'review' : 'todo'));
      const r = await api('/api/tickets?status=' + q);
      list = r.tickets || [];
    }
    if(!list.length){
      let emptyTip;
      if(teacherMode){
        emptyTip = S.mineFilter === 'review' ? '交回的单都在这，出题人确认后就结单了'
          : (S.mineFilter === 'open' ? '手头没有没做完的题了' : '这里还没有单子');
      } else {
        emptyTip = S.mineFilter === 'review' ? '没有要你确认的单' : '还没有答疑单';
      }
      box.innerHTML = `<div class="empty"><div class="icon">☰</div><div class="t">${emptyTip}</div></div>`;
      return;
    }
    box.innerHTML = list.map(t=>ticketCard(t,'mine')).join('');
    bindCards(box);
  } catch(e){
    box.innerHTML = `<div class="empty"><div class="t">${esc(e.message)}</div></div>`;
  }
}

/* ============================================================
   答疑单详情页
============================================================ */
async function openTicket(id){
  const fromDetail = (S.view === 'detail');
  S.detailId = id;
  setView('detail');
  if(!fromDetail){ try { history.pushState({detail:1}, ''); } catch(e){} }
  const box = $('#detailBody');
  box.innerHTML = '<div class="empty"><div class="t">加载中…</div></div>';
  let t;
  try {
    const r = await api('/api/tickets?id=' + id);
    t = (r.tickets || [])[0];
  } catch(e){
    box.innerHTML = `<div class="empty"><div class="t">${esc(e.message)}</div></div>`;
    return;
  }
  if(!t){ box.innerHTML = '<div class="empty"><div class="t">答疑单不存在</div></div>'; return; }

  const stText = stTextOf(t.status);
  const mine = isTeacher() && t.teacher_id === S.identity.teacherId;
  const canFinish = t.status === 'claimed' && mine;
  const canConfirm = t.status === 'review' && !isTeacher();

  box.innerHTML = `
    <div class="detail-head">
      <div class="student">${esc(t.student)}</div>
      <span class="tag subject">${esc(t.subject)}</span>
      <span class="tag u-${esc(t.urgency)}">${esc(t.urgency)}</span>
      <span class="tag s-${t.status}">${stText}</span>
    </div>
    <div class="code" style="margin:0 0 10px">${esc(t.code)}</div>

    ${t.remark ? `<div class="remark" style="margin-top:0">${esc(t.remark)}</div>` : ''}

    ${(t.images||[]).length ? `<div class="card" style="margin-top:12px">
      <div class="label" style="margin-bottom:2px">题目图片 · ${t.q_count} 张</div>
      <div class="imgwall">
        ${(t.images||[]).map((f,i)=>`<div class="shot">
            <img src="/uploads/${esc(f)}" alt="题目${i+1}" loading="lazy" data-zoom="${esc(f)}"></div>`).join('')}
      </div>
      <div class="tip" style="margin-top:12px">点图片放大，多张可左右滑动翻看；双指可缩放；关闭后还停在这一单。</div>
    </div>` : ''}

    <div class="card">
      <div class="meta" style="margin-top:0">
        <span>提交 ${shortTime(t.created_at)}</span>
        ${t.teacher_name ? `<span>负责 ${esc(t.teacher_name)}</span>` : '<span>还没人认领</span>'}
        ${t.claimed_at ? `<span>认领 ${shortTime(t.claimed_at)}</span>` : ''}
        ${t.finished_at ? `<span>交回 ${shortTime(t.finished_at)}</span>` : ''}
        ${t.confirmed_at ? `<span>确认 ${shortTime(t.confirmed_at)}</span>` : ''}
        ${t.submitter ? `<span>发题 ${esc(t.submitter)}</span>` : ''}
      </div>
      ${t.answer_note ? `<div class="label" style="margin-top:14px;margin-bottom:4px">答疑说明</div>
        <div class="remark" style="margin:0">${esc(t.answer_note)}</div>` : ''}
      ${(t.answer_images||[]).length ? `<div class="label" style="margin-top:12px;margin-bottom:4px">答疑图片</div>
        <div class="imgwall">${t.answer_images.map(f=>`<div class="shot">
          <img src="/uploads/${esc(f)}" alt="" loading="lazy" data-zoom="${esc(f)}"></div>`).join('')}</div>` : ''}
    </div>

    ${t.status === 'pending' ? `
      <div class="card">
        <div class="label">这一单还没人接</div>
        ${isTeacher()
          ? `<button class="btn primary" id="btnClaimOne">我来认领</button>`
          : `<div class="tip">切换到老师身份后，就能在这里认领。</div>`}
      </div>` : ''}

    ${canFinish ? `
      <div class="card">
        <div class="field">
          <label class="label">答疑说明 <span class="opt">选填</span></label>
          <textarea class="input" id="fAnswerNote" rows="2" placeholder="比如：并联分流已讲清，学生会了"></textarea>
        </div>
        <div class="field">
          <label class="label">答疑图片 <span class="opt">选填，可传板书或过程</span></label>
          <div class="pick-btns">
            <button class="pick" id="btnAnsCamera">拍照</button>
            <button class="pick" id="btnAnsAlbum">从相册选</button>
          </div>
          <input type="file" id="ansCamera" accept="image/*" capture="environment" hidden>
          <input type="file" id="ansAlbum" accept="image/*" multiple hidden>
          <div class="thumbs" id="ansThumbs"></div>
        </div>
        <button class="btn green" id="btnDoFinish">讲完了，交回给出题人</button>
        <div class="tip" style="margin-top:8px">交回后出题人会收到提示，他点「确认完成」这一单才真正结单。</div>
        <button class="btn ghost small" id="btnHandback" style="width:100%;margin-top:10px">答不了，退回公共池</button>
      </div>` : ''}

    ${canConfirm ? `
      <div class="card" style="border:1.5px solid #ffd8a8;background:#fffdf7">
        <div class="label" style="margin-bottom:4px">老师已交回，等你确认</div>
        <div class="tip" style="margin-bottom:0">看过答疑说明/图片，没问题就点下面结单；有问题可以退回给老师重讲。</div>
        <button class="btn green" id="btnConfirmDone" style="margin-top:12px">确认完成（结单）</button>
        <div class="acts">
          <button class="btn ghost small" id="btnBackTeacher">退回给老师重讲</button>
          <button class="btn ghost small" id="btnBackPool">退回公共池</button>
        </div>
      </div>` : ''}

    ${t.status === 'review' && isTeacher() ? `
      <div class="card">
        <div class="label" style="margin-bottom:4px">已交回，等出题人确认</div>
        <div class="tip">出题人确认后这一单才真正结单，你的“手头未完成”已经先减掉了。</div>
      </div>` : ''}

    ${t.status === 'done' ? `
      <div class="card">
        <div class="label" style="margin-bottom:4px">这一单已经结单</div>
        <div class="tip">出题人已确认完成${t.confirmed_at ? '（' + shortTime(t.confirmed_at) + '）' : ''}。</div>
      </div>` : ''}
  `;

  box.querySelectorAll('.imgwall').forEach(wall=>{
    const imgs = Array.from(wall.querySelectorAll('[data-zoom]'));
    if(!imgs.length) return;
    const card = wall.closest('.card');
    const labEl = card && card.querySelector('.label');
    const label = (labEl ? labEl.textContent : '图片').replace(/·.*$/, '').trim() || '图片';
    const files = imgs.map(im => im.dataset.zoom);
    imgs.forEach((im, i)=>{
      im.onclick = ()=> openGallery(files, i, label);
    });
  });

  const c = $('#btnClaimOne');
  if(c) c.onclick = ()=> claimTicket(t.id).then(()=> openTicket(t.id));

  const cd = $('#btnConfirmDone');
  if(cd) cd.onclick = async ()=>{
    cd.disabled = true; cd.textContent = '确认中…';
    await confirmTicket(t.id);
  };
  const bt = $('#btnBackTeacher');
  if(bt) bt.onclick = ()=> rejectTicket(t.id, 'claimed');
  const bp = $('#btnBackPool');
  if(bp) bp.onclick = ()=> rejectTicket(t.id, 'pool');

  const hb = $('#btnHandback');
  if(hb) hb.onclick = async ()=>{
    try { await api('/api/tickets/handback', {id:t.id}); toast('已退回公共池');
      refreshBadges(); setView('mine'); }
    catch(e){ toast(e.message, true); }
  };

  const draft = [];
  const renderAns = ()=>{
    $('#ansThumbs').innerHTML = draft.map((s,i)=>
      `<div class="thumb"><img src="${s}" alt=""><button class="x" data-i="${i}">✕</button></div>`).join('');
    $('#ansThumbs').querySelectorAll('.x').forEach(b=>{
      b.onclick = ()=>{ draft.splice(Number(b.dataset.i),1); renderAns(); };
    });
  };
  const grab = async files=>{
    for(const f of Array.from(files||[]).slice(0, 10 - draft.length)){
      try { draft.push(await fileToDataURL(f, 1500, 0.8)); renderAns(); } catch(e){}
    }
  };
  const cam = $('#btnAnsCamera'), alb = $('#btnAnsAlbum');
  if(cam) cam.onclick = ()=> $('#ansCamera').click();
  if(alb) alb.onclick = ()=> $('#ansAlbum').click();
  if($('#ansCamera')) $('#ansCamera').onchange = e => { grab(e.target.files); e.target.value=''; };
  if($('#ansAlbum')) $('#ansAlbum').onchange = e => { grab(e.target.files); e.target.value=''; };

  const df = $('#btnDoFinish');
  if(df) df.onclick = async ()=>{
    df.disabled = true; df.textContent = '提交中…';
    try {
      await api('/api/tickets/finish', {id:t.id, note: $('#fAnswerNote').value.trim(), images: draft});
      toast('已交回，等出题人确认后结单');
      refreshBadges();
      setView('mine');
    } catch(e){
      toast(e.message, true);
      df.disabled = false; df.textContent = '讲完了，交回给出题人';
    }
  };
}

/* ============================================================
   统计
============================================================ */
async function loadStats(){
  try {
    const r = await api('/api/stats');
    S.stats = r;
    const s = r.summary;
    $('#statsTime').textContent = '更新 ' + shortTime(r.serverTime);
    $('#summaryGrid').innerHTML = `
      <div class="stat warn"><div class="n">${s.pending}</div><div class="l">待认领</div></div>
      <div class="stat blue"><div class="n">${s.claimed}</div><div class="l">答疑中</div></div>
      <div class="stat warn"><div class="n">${s.review||0}</div><div class="l">待确认</div></div>
      <div class="stat good"><div class="n">${s.done}</div><div class="l">已完成</div></div>
      <div class="stat good"><div class="n">${s.today_done}</div><div class="l">今日完成</div></div>
      <div class="stat"><div class="n">${s.images}</div><div class="l">题目图片</div></div>`;

    const teachers = r.teachers || [];
    $('#teacherTable').innerHTML = teachers.length ? `
      <table class="table">
        <thead><tr><th style="text-align:left">老师</th><th>答疑中</th><th>待确认</th><th>已完成</th><th>今日</th></tr></thead>
        <tbody>${teachers.map(t=>`
          <tr>
            <td class="name">${esc(t.name)}<div style="font-weight:400;font-size:11px;color:#93a0b4">${(t.subjects||[]).join(' / ') || '未设置科目'}</div></td>
            <td class="num ${t.open?'':'z'}">${t.open}</td>
            <td class="num ${t.review?'':'z'}">${t.review||0}</td>
            <td class="num ${t.done?'':'z'}">${t.done}</td>
            <td class="num ${t.today_done?'':'z'}">${t.today_done}</td>
          </tr>`).join('')}
        </tbody>
      </table>` : '<div class="empty"><div class="t">还没有老师</div></div>';

    const subs = r.subjects || [];
    $('#subjectTable').innerHTML = `
      <table class="table">
        <thead><tr><th style="text-align:left">科目</th><th>待认领</th><th>答疑中</th><th>待确认</th><th>已完成</th></tr></thead>
        <tbody>${subs.map(x=>`
          <tr>
            <td class="name">${esc(x.name)}</td>
            <td class="num ${x.pending?'':'z'}">${x.pending}</td>
            <td class="num ${x.claimed?'':'z'}">${x.claimed}</td>
            <td class="num ${x.review?'':'z'}">${x.review||0}</td>
            <td class="num ${x.done?'':'z'}">${x.done}</td>
          </tr>`).join('')}
        </tbody>
      </table>`;
  } catch(e){
    $('#summaryGrid').innerHTML = `<div class="empty" style="grid-column:1/-1"><div class="t">${esc(e.message)}</div></div>`;
  }
}

/* ============================================================
   徽标
============================================================ */
async function refreshBadges(){
  try {
    const r = await api('/api/stats');
    const s = r.summary;
    const bp = $('#badgePool');
    bp.textContent = s.pending;
    bp.className = 'badge' + (s.pending ? ' on' : '');
    const me = (r.teachers || []).find(t => t.id === S.identity.teacherId);
    const bm = $('#badgeMine');
    const mineN = isTeacher()
      ? ((me && ((me.open || 0) + (me.review || 0))) || 0)
      : (s.review || 0);
    if(mineN){ bm.textContent = mineN; bm.className = 'badge on'; }
    else { bm.className = 'badge'; }
    renderReviewNotice(s.review || 0, me);
  } catch(e){}
}

function renderReviewNotice(reviewN, me){
  const boxes = [$('#noticeUpload'), $('#noticeMine')].filter(Boolean);
  const teacherMode = isTeacher();
  const n = teacherMode ? ((me && me.review) || 0) : reviewN;
  boxes.forEach(box=>{
    const txt = box.querySelector('.txt');
    const go = box.querySelector('.go');
    if(n > 0){
      txt.textContent = teacherMode
        ? `你已交回 ${n} 张，等出题人确认后正式结单`
        : `有 ${n} 张老师已经讲完交回了，等你确认才算完成`;
      if(go) go.textContent = teacherMode ? '查看' : '去确认';
      box.classList.add('on');
    } else {
      box.classList.remove('on');
    }
  });
}

/* ============================================================
   身份页
============================================================ */
function renderIdentView(){
  const bound = isTeacher();
  const teachers = S.cfg.teachers || [];
  const showList = bound ? !!S.identShowList : true;
  let html = '';

  if(bound){
    html += `
      <div class="card">
        <div class="label" style="margin-bottom:6px">这台设备已绑定</div>
        <div style="font-size:21px;font-weight:700;letter-spacing:.3px">${esc(S.identity.name)} <span style="font-size:14px;font-weight:500;color:#6b7686">老师</span></div>
        <div class="tip" style="margin-top:10px">已经记住了，以后打开直接进来，不用再选。换手机或者换人才需要重新选一次。</div>
        <div class="acts" style="margin-top:12px">
          <button class="btn ghost small" id="btnChangeTeacher" style="flex:1">换一位老师</button>
          <button class="btn ghost small" id="btnBeSubmitter" style="flex:1">改成发题人</button>
        </div>
      </div>`;
  } else {
    html += `
      <div class="card">
        <div class="label" style="margin-bottom:4px">发题人（教务 / 前台）</div>
        <div class="tip">只负责收题、录题、看进度，不用填自己的名字。</div>
        <button class="btn primary" id="btnBeSubmitter" style="margin-top:12px">用发题人身份进入</button>
      </div>`;
  }

  if(showList){
    html += `
      <div class="section-title"><h2>我是老师</h2><span class="hint">点自己的名字就行</span></div>
      <div class="card">
        <div class="chips">
          ${teachers.length ? teachers.map(t=>`
            <button class="chip ${(S.identity.teacherId===t.id)?'on':''}" data-tid="${t.id}">
              ${esc(t.name)}<span style="opacity:.7;font-weight:400"> · ${(t.subjects||[]).join('/')||'未设置科目'}</span>
            </button>`).join('') : '<div class="tip">还没有老师，先去「设置」里添加</div>'}
        </div>
        <div class="tip" style="margin-top:10px">选一次就记住，下次打开直接进来。</div>
      </div>`;
  }

  $('#identBody').innerHTML = html;

  const cb = $('#btnChangeTeacher');
  if(cb) cb.onclick = ()=>{ S.identShowList = true; renderIdentView(); };

  const sb = $('#btnBeSubmitter');
  if(sb) sb.onclick = ()=>{
    S.identity = {role:'submitter', name:'发题人', teacherId:null, subjects:[]};
    saveIdentity(); renderIdentity(); refreshBadges();
    toast('已切换成发题人');
    S.identShowList = false;
    setView('upload');
  };

  $('#identBody').querySelectorAll('[data-tid]').forEach(b=>{
    b.onclick = ()=>{
      const t = teachers.find(x=>x.id === Number(b.dataset.tid));
      if(!t) return;
      S.identity = {role:'teacher', name:t.name, teacherId:t.id, subjects:t.subjects||[]};
      saveIdentity(); renderIdentity(); refreshBadges();
      toast('已记住：' + t.name + ' 老师');
      S.identShowList = false;
      setView('upload');
    };
  });
}

/* ============================================================
   设置
============================================================ */
function renderTeacherAdmin(){
  const box = $('#teacherAdmin');
  const ts = S.cfg.teachers || [];
  const cnt = $('#teacherCount');
  if(cnt) cnt.textContent = ts.length + ' 位';
  if(!ts.length){ box.innerHTML = '<div class="empty"><div class="t">还没有老师</div></div>'; return; }
  box.innerHTML = ts.map(t=>`
    <div class="card" style="padding:14px">
      <div style="display:flex;align-items:center;gap:8px;margin-bottom:10px">
        <input class="input" style="padding:9px 12px;font-weight:600" value="${esc(t.name)}" data-tname="${t.id}">
        <button class="btn ghost tiny" data-tdel="${t.id}">移除</button>
      </div>
      <div class="chips">
        ${S.cfg.subjects.map(s=>`<button class="chip ${(t.subjects||[]).includes(s)?'on':''}"
          style="padding:6px 12px;font-size:13px" data-tid="${t.id}" data-sub="${esc(s)}">${esc(s)}</button>`).join('')}
      </div>
    </div>`).join('');

  box.querySelectorAll('[data-tid][data-sub]').forEach(b=>{
    b.onclick = async ()=>{
      const id = Number(b.dataset.tid), sub = b.dataset.sub;
      const t = S.cfg.teachers.find(x=>x.id===id);
      let subs = (t.subjects||[]).slice();
      subs = subs.includes(sub) ? subs.filter(x=>x!==sub) : subs.concat([sub]);
      try {
        await api('/api/teachers', {action:'update', id, subjects: subs});
        t.subjects = subs; renderTeacherAdmin();
      } catch(e){ toast(e.message, true); }
    };
  });
  box.querySelectorAll('[data-tname]').forEach(inp=>{
    inp.onchange = async ()=>{
      const id = Number(inp.dataset.tname), name = inp.value.trim();
      if(!name) return;
      try { await api('/api/teachers', {action:'update', id, name}); await reloadConfig(); toast('已保存'); }
      catch(e){ toast(e.message, true); }
    };
  });
  box.querySelectorAll('[data-tdel]').forEach(b=>{
    b.onclick = async ()=>{
      if(!confirm('把这位老师从名单移除？已有的答疑单不受影响。')) return;
      try { await api('/api/teachers', {action:'delete', id: Number(b.dataset.tdel)});
        await reloadConfig(); toast('已移除'); }
      catch(e){ toast(e.message, true); }
    };
  });
}

function renderNewTeacherChips(){
  const box = $('#newTeacherSubs');
  if(!box.dataset.sel) box.dataset.sel = '[]';
  const sel = JSON.parse(box.dataset.sel);
  box.innerHTML = S.cfg.subjects.map(s=>
    `<button class="chip ${sel.includes(s)?'on':''}" style="padding:7px 13px;font-size:13px" data-s="${esc(s)}">${esc(s)}</button>`).join('');
  box.querySelectorAll('.chip').forEach(c=>{
    c.onclick = ()=>{
      const cur = JSON.parse(box.dataset.sel), s = c.dataset.s;
      box.dataset.sel = JSON.stringify(cur.includes(s) ? cur.filter(x=>x!==s) : cur.concat([s]));
      renderNewTeacherChips();
    };
  });
}

async function reloadConfig(){
  S.cfg = await api('/api/config');
  if(isTeacher()){
    const t = (S.cfg.teachers||[]).find(x=>x.id===S.identity.teacherId);
    if(t) S.identity.subjects = t.subjects;
  }
  renderFormChips(); renderPoolFilter(); renderTeacherAdmin(); renderNewTeacherChips();
}

/* ============================================================
   图片放大（页内浮层，不跳页；多张能左右滑；关掉还留在这一单）
============================================================ */
const LB = {on:false, skipPop:0, files:[], idx:0, label:'图片'};

function openGallery(files, idx, label){
  const list = (files || []).filter(Boolean);
  if(!list.length) return;
  LB.files = list;
  LB.idx = Math.max(0, Math.min(idx || 0, list.length - 1));
  LB.label = label || '图片';

  const track = $('#lightboxTrack');
  track.innerHTML = list.map(f=>
    `<div class="lbSlide"><img src="/uploads/${encodeURIComponent(f)}" alt=""></div>`).join('');

  $('#lightbox').classList.add('on');
  document.body.style.overflow = 'hidden';
  $('#lightboxPrev').hidden = list.length < 2;
  $('#lightboxNext').hidden = list.length < 2;
  $('#lightboxHint').textContent = list.length > 1
    ? '左右滑动看下一张 · 双指放大 · 点 × 关闭'
    : '双指可放大 · 点 × 关闭';

  const go = ()=>{
    track.scrollLeft = track.clientWidth * LB.idx;
    paintLbCount();
  };
  requestAnimationFrame(go);
  setTimeout(go, 60);

  if(!LB.on){ LB.on = true; try { history.pushState({lb:1}, ''); } catch(e){} }
}

function paintLbCount(){
  const n = LB.files.length;
  $('#lightboxCount').textContent = n > 1
    ? `${LB.label} · ${LB.idx + 1} / ${n}`
    : LB.label;
}

function lbGoto(i){
  const n = LB.files.length;
  if(n < 2) return;
  LB.idx = Math.max(0, Math.min(i, n - 1));
  const track = $('#lightboxTrack');
  track.scrollTo({left: track.clientWidth * LB.idx, behavior:'smooth'});
  paintLbCount();
}

function closeLightbox(fromPop){
  if(!LB.on) return;
  LB.on = false;
  $('#lightbox').classList.remove('on');
  $('#lightboxTrack').innerHTML = '';
  LB.files = [];
  document.body.style.overflow = '';
  if(!fromPop){
    try {
      if(history.state && history.state.lb){ LB.skipPop++; history.back(); }
    } catch(e){}
  }
}

/* ============================================================
   视图切换
============================================================ */
const TAB_VIEWS = ['upload','pool','mine','stats','settings'];

function setView(v){
  if(S.view !== 'detail' && S.view !== 'ident') S.prevView = S.view;
  if(v === 'ident' && S.view !== 'ident') S.identShowList = !isTeacher();
  S.view = v;
  $$('.view').forEach(x => x.classList.remove('on'));
  const el = $('#view-' + v);
  if(el) el.classList.add('on');
  $$('.tab').forEach(t => t.classList.toggle('on', t.dataset.view === v));
  window.scrollTo(0, 0);
  if(v === 'pool') loadPool();
  if(v === 'mine'){ renderMineFilter(); loadMine(); }
  if(v === 'stats') loadStats();
  if(v === 'settings'){ renderTeacherAdmin(); renderNewTeacherChips(); refreshAccessUrl(); }
  if(v === 'ident') renderIdentView();
}

/* ============================================================
   访问地址
============================================================ */
function publicUrl(){
  const pub = (S.cfg && S.cfg.publicUrl) || '';
  if(pub) return pub;
  const o = location.origin;
  if(!o.includes('127.0.0.1') && !o.includes('localhost') && !/^http:\/\/192\./.test(o) && !/^http:\/\/10\./.test(o) && !/^http:\/\/172\./.test(o)) return o;
  return '';
}
function refreshAccessUrl(){
  const url = publicUrl();
  const local = location.origin;
  const key = (S.cfg && S.cfg.shareKey) || '';
  /* 手机访问那一行：云端显示公网域名，本地显示局域网地址 */
  const lan = (S.cfg && S.cfg.lanUrl) || '';
  const phone = $('#phoneUrl'), tag = $('#netTag');
  if(phone && tag){
    if(lan){ phone.textContent = lan; tag.textContent = '同一 Wi-Fi'; tag.className = 'chip2 gray'; }
    else { phone.textContent = url || local; tag.textContent = '公网'; tag.className = 'chip2'; }
  }
  if(!url){
    $('#accessUrl').textContent = lan || local;
    $('#accessTip').textContent = lan
      ? '这是本机局域网地址：同一 Wi-Fi 下的手机能扫码用；想让不在同一网络的人用，就走云端网址（dati-desk.onrender.com）。'
      : '公网通道还没建立（请用桌面的「启动答疑系统」双击启动，不要只开 python app.py）';
    if(!lan){ $('#qrBox').innerHTML = ''; return; }
  } else {
    $('#accessUrl').textContent = url;
    $('#accessTip').textContent = '老师微信里点开或扫下面二维码就能用，不用注册、不用密码，第一次进去选一次自己名字就记住了。';
  }
  const base = url || lan;
  const shareUrl = key ? base + (base.includes('?') ? '&' : '?') + 'k=' + key : base;
  const draw = ()=>{
    if(!window.QRCode) return;
    const box = $('#qrBox');
    box.innerHTML = '<div id="qrcode" style="display:inline-block;padding:8px;background:#fff;border-radius:12px"></div><div style="font-size:12px;color:#6b7686;margin-top:6px">老师扫码直接进入（长按二维码可保存转发）</div>';
    new QRCode($('#qrcode'), {text: shareUrl, width: 132, height: 132, correctLevel: QRCode.CorrectLevel.M});
  };
  if(window.QRCode) return draw();
  if(window.__qrLoading) return;
  window.__qrLoading = true;
  /* 二维码脚本多备几个源，哪个通就用哪个；全挂了也不影响复制网址 */
  const cdns = [
    'https://fastly.jsdelivr.net/npm/qrcodejs@1.0.0/qrcode.min.js',
    'https://cdn.jsdelivr.net/npm/qrcodejs@1.0.0/qrcode.min.js',
    'https://unpkg.com/qrcodejs@1.0.0/qrcode.min.js'
  ];
  const tryLoad = (i)=>{
    if(i >= cdns.length){
      window.__qrLoading = false;
      $('#qrBox').innerHTML = '<div style="font-size:12px;color:#8b96a8">二维码没加载出来，直接复制上面的网址发给老师也一样能用。</div>';
      return;
    }
    const s = document.createElement('script');
    s.src = cdns[i];
    s.onload = draw;
    s.onerror = ()=> tryLoad(i + 1);
    document.head.appendChild(s);
  };
  tryLoad(0);
}

/* ============================================================
   初始化
============================================================ */
async function boot(){
  loadIdentity();
  try { S.cfg = await api('/api/config'); }
  catch(e){ toast(e.message, true); }
  renderIdentity();
  renderFormChips();
  renderPoolFilter();
  renderMineFilter();
  renderThumbs();
  loadStudents();
  checkShareKey();
  refreshBadges();
  refreshAccessUrl();
}

/* 老二维码进来说明一句，不挡人用 */
function checkShareKey(){
  const k = new URLSearchParams(location.search).get('k');
  if(!k || !S.cfg || !S.cfg.shareKey) return;
  if(k === S.cfg.shareKey) return;
  const bar = $('#staleBar');
  bar.innerHTML = '这张二维码是旧的（老师换过新码），不影响你现在用；想省事就跟老师要一张最新的二维码。';
  bar.hidden = false;
}

/* ---- 事件 ---- */
$('#identBtn').onclick = ()=> setView('ident');
$('#btnSubmit').onclick = submitTicket;

/* ---- 粘贴群消息自动填单 ---- */
$('#pasteToggle').onclick = ()=>{
  const panel = $('#pastePanel');
  panel.hidden = !panel.hidden;
  $('#pasteArrow').textContent = panel.hidden ? '展开' : '收起';
  if(!panel.hidden) setTimeout(()=>{ try{ $('#pasteText').focus(); }catch(e){} }, 60);
};
$('#btnParse').onclick = ()=>{
  const v = ($('#pasteText').value || '').trim();
  if(!v){ toast('先把群里那段话粘进来', true); return; }
  const p = parseGroupMessage(v);
  if(!p){ toast('没看清内容，再粘一次试试', true); return; }
  applyParsedMessage(p);
  toast('已经填到下面的表单了');
};
$('#btnClearPaste').onclick = ()=>{
  $('#pasteText').value = '';
  const hint = $('#parseHint');
  hint.textContent = '自动找出学生、科目、紧急程度和题目内容，填到下面的表单；识别不到的你自己补一下就行。';
  hint.style.background = '';
  hint.style.color = '';
};
$('#btnCamera').onclick = ()=> $('#fileCamera').click();
$('#btnAlbum').onclick = ()=> $('#fileAlbum').click();
$('#drop').onclick = e => {
  const t = e.target;
  if(t.id === 'drop' || t.id === 'dropText' || t.classList.contains('small')) $('#fileAlbum').click();
};
$('#fileCamera').onchange = e => { addFiles(e.target.files); e.target.value = ''; };
$('#fileAlbum').onchange = e => { addFiles(e.target.files); e.target.value = ''; };
$$('.tab').forEach(t => t.onclick = ()=> setView(t.dataset.view));
$$('[data-back]').forEach(b => b.onclick = ()=>{
  const hs = history.state || {};
  if(hs.lb || hs.detail){ history.back(); return; }
  setView(S.prevView === 'detail' ? 'mine' : (S.prevView === 'ident' ? 'upload' : S.prevView));
});
$$('[data-goreview]').forEach(b => b.onclick = ()=>{ S.mineFilter = 'review'; setView('mine'); });

$('#btnCopyUrl').onclick = async ()=>{
  const t = publicUrl() || (S.cfg && S.cfg.lanUrl) || location.origin;
  try { await navigator.clipboard.writeText(t); toast('网址已复制'); }
  catch(e){ toast('复制失败，请手动选择文字', true); }
};
$('#btnExport').onclick = ()=>{ location.href = '/api/export.csv'; };

$('#btnResetQr').onclick = async ()=>{
  if(!confirm('换成新二维码后，之前发到群里的旧码就作废了（老师扫旧码会提示失效）。确定重置？')) return;
  try{
    const r = await api('/api/share/reset', {});
    if(S.cfg) S.cfg.shareKey = r.shareKey;
    refreshAccessUrl();
    toast('已换成新二维码，旧码作废');
  }catch(e){ toast(e.message, true); }
};

/* ---- 折叠分组：点标题展开/收起 ---- */
$$('.acc-head').forEach(h => h.onclick = ()=>{
  const box = document.getElementById(h.dataset.acc);
  if(!box) return;
  const open = box.classList.contains('open');
  box.classList.toggle('open', !open);
  if(!open && box.id === 'accShare') refreshAccessUrl();
});

/* ---- 图片放大浮层：关掉还留在原页面，多张可左右滑 ---- */
$('#lightboxClose').onclick = ()=> closeLightbox();
$('#lightboxTrack').addEventListener('scroll', ()=>{
  if(!LB.on) return;
  const track = $('#lightboxTrack');
  const w = track.clientWidth || 1;
  const i = Math.round(track.scrollLeft / w);
  if(i !== LB.idx && i >= 0 && i < LB.files.length){
    LB.idx = i;
    paintLbCount();
  }
}, {passive:true});
$('#lightboxPrev').onclick = ()=> lbGoto(LB.idx - 1);
$('#lightboxNext').onclick = ()=> lbGoto(LB.idx + 1);
document.addEventListener('keydown', e => {
  if(!LB.on) return;
  if(e.key === 'Escape') closeLightbox();
  if(e.key === 'ArrowRight') lbGoto(LB.idx + 1);
  if(e.key === 'ArrowLeft') lbGoto(LB.idx - 1);
});
window.addEventListener('popstate', ()=>{
  if(LB.on){ closeLightbox(true); return; }
  if(LB.skipPop > 0){ LB.skipPop--; return; }
  if(S.view === 'detail'){
    setView(S.prevView === 'detail' ? 'mine' : (S.prevView === 'ident' ? 'upload' : S.prevView));
  }
});
$('#btnAddTeacher').onclick = async ()=>{
  const name = $('#newTeacherName').value.trim();
  if(!name) return toast('填老师姓名', true);
  const subs = JSON.parse($('#newTeacherSubs').dataset.sel || '[]');
  try {
    await api('/api/teachers', {action:'add', name, subjects: subs});
    $('#newTeacherName').value = '';
    $('#newTeacherSubs').dataset.sel = '[]';
    await reloadConfig();
    toast('已添加 ' + name);
  } catch(e){ toast(e.message, true); }
};

setInterval(()=>{
  if(document.hidden) return;
  if(S.view === 'pool') loadPool();
  if(S.view === 'mine') loadMine();
  if(S.view === 'stats') loadStats();
  refreshBadges();
}, 15000);

boot();

