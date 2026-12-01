/* NutriControle na Cloudflare: oferece ao app as mesmas peças que o Claude oferece no artefato
   (banco "db", IA "sample", arquivos "assets", usuário "user"), falando com as rotas /api deste site.
   O app em si não muda: ele continua chamando window.claude.use(nome). */
(function () {
  if (window.claude && window.claude.use) return; // dentro do Claude, não interfere
  const API = '/api';
  const CACHE_KEY = 'ncperf_cf_cache', OUTBOX_KEY = 'ncperf_cf_outbox';
  const err = (code, message) => ({ code, message });

  const SESSION_MSG = 'Sessão expirada: recarregue a página e entre de novo.';
  /* fase n · decisão 4 do Antonio (30/11/2026): "Uma aba grava por vez". O app (index.html, NC_ABA) diz qual aba grava; só ela mexe na fila, na base,
     no vetor, na cópia do aparelho e no servidor. A outra espelha a cópia do aparelho. Sem o NC_ABA (ou sem mecanismo), grava como antes. */
  const canW = () => { try { return !window.NC_ABA || window.NC_ABA.can(); } catch (e) { return true; } };
  async function call(method, url, body, headers) {
    let r;
    // limite de tempo: rede presa conta como "sem conexão" (envio de foto/vídeo tem prazo maior)
    const ac = new AbortController(); const tm = setTimeout(() => ac.abort(), url.startsWith('/assets') && method === 'POST' ? 180000 : url === '/ping' ? 8000 : 25000);
    try {
      try { r = await fetch(API + url, { method, body, headers, credentials: 'same-origin', cache: 'no-store', redirect: 'manual', signal: ac.signal }); }
      catch (e) { throw err('offline', 'Sem conexão com o servidor'); }
      // Sessão do Cloudflare Access vencida: as rotas respondem com redirecionamento para o login (ou 401 da checagem do site).
      if (r.type === 'opaqueredirect' || r.status === 401 || (r.status >= 300 && r.status < 400)) { S.authErr = true; throw err('session_expired', SESSION_MSG); }
      S.authErr = false;
      let j = null;
      // o limite de tempo vale também para a leitura do corpo: resposta que para no meio conta como "sem conexão"
      try { j = await r.json(); } catch (e) { if (ac.signal.aborted) throw err('offline', 'Sem conexão com o servidor'); }
      if (r.ok && !j) throw err('not_json', 'Resposta inesperada do site');
      if (!r.ok || !j) throw err((j && j.code) || 'http_' + r.status, (j && j.message) || ('Erro ' + r.status));
      return j;
    } finally { clearTimeout(tm); }
  }

  /* ---------------- banco ----------------
     Regras (QA 4, dados reais):
     - "pronto" só depois de LER o servidor com sucesso. Erro ou banco vazio nunca contam como sincronizado.
     - Com cópia no aparelho e servidor fora (sem rede, erro 5xx, sessão vencida), abre a cópia marcada como "desatualizada".
     - Nada é enviado ao servidor antes da primeira leitura bem-sucedida da sessão: as gravações ficam na fila.
     - A fila de envio vive na memória e é copiada para o aparelho; se não couber, o cache é descartado para dar lugar a ela
       e, se ainda assim não couber, o app avisa. */
  const S = { docs: {}, ver: {}, since: 0, ready: false, synced: false, stale: false, authErr: false, srvErr: '', quota: false, noCache: false, listeners: new Set(), timer: null };
  const clone = v => v == null ? v : JSON.parse(JSON.stringify(v));
  let HAD_CACHE = false;
  try { const c = JSON.parse(localStorage.getItem(CACHE_KEY) || 'null'); if (c && c.docs) { S.docs = c.docs; S.since = c.since || 0; S.ver = c.ver || {}; HAD_CACHE = Object.keys(S.docs).length > 0; } } catch (e) {}
  let OUT = {};
  try { const o = JSON.parse(localStorage.getItem(OUTBOX_KEY) || '{}'); if (o && typeof o === 'object') OUT = o; } catch (e) {}
  // o que está na fila é a versão mais nova deste aparelho: vale sobre o cache (que pode ter sido descartado)
  Object.entries(OUT).forEach(([p, v]) => { if (v === null) delete S.docs[p]; else S.docs[p] = clone(v); });
  /* QA 11 · 2ª passada (C2-01, duas abas): a fila fica no aparelho e é a mesma para todas as abas. LASTP = o que esta aba deixou na fila guardada para
     cada registro. Se outra aba guardou outra alteração do mesmo registro, ela é juntada à desta (antes, a gravação desta aba tirava a da outra da fila
     guardada e, se a outra aba fechasse antes de enviar, a alteração sumia; e o envio confirmado desta aba tirava da fila a alteração da outra) */
  const LASTP = {}; Object.keys(OUT).forEach(p => { LASTP[p] = JSON.stringify(OUT[p]); });
  /* dono de cada registro da fila guardada = a aba que gravou por último (o conteúdo igual não diz de quem é) */
  const OWN_KEY = 'ncperf_cf_own';
  const lsGet = k => { try { const o = JSON.parse(localStorage.getItem(k) || '{}'); return o && typeof o === 'object' ? o : {}; } catch (e) { return {}; } };
  const queued = () => Object.keys(OUT).length;
  /* QA 7 (P-01, P-02, C-04): base de cada edição na fila = o documento como este aparelho o tinha ANTES de mexer. Com ela, o que outro
     aparelho gravou no mesmo documento é juntado campo a campo (o que este aparelho não mexeu fica com o valor do servidor), em vez de
     ser apagado. Até dois níveis abaixo do documento (ex.: muscleConfirm por exercício, session por campo, meals por refeição).
     Listas (itens de uma refeição, atividades) contam como um valor só. Campo mexido nos dois lados: vale o deste aparelho, como antes. */
  const BASE_KEY = 'ncperf_cf_base';
  let BASE = {};
  try { const b = JSON.parse(localStorage.getItem(BASE_KEY) || '{}'); if (b && typeof b === 'object') BASE = b; } catch (e) {}
  Object.keys(BASE).forEach(p => { if (!(p in OUT)) delete BASE[p]; });
  /* QA 11 · 2ª passada (C2-01, duas abas): BVER = versão do servidor de cada base. Ao abrir, a fila guardada pode ser de uma aba que não leu a versão
     que o cache (gravado por outra aba) já tem; a leitura do servidor só traz o que mudou depois do cache, então a junção é feita ao abrir (fim do arquivo) */
  const BVER_KEY = 'ncperf_cf_bver'; let BVER = {};
  try { const o = JSON.parse(localStorage.getItem(BVER_KEY) || '{}'); if (o && typeof o === 'object') BVER = o; } catch (e) {}
  const saveBase = () => { if (!canW()) return; // fase n (decisão 4)
    try {
      // preserva a base que outra aba guardou para um registro que ainda está na fila do aparelho
      let all = BASE;
      const foreign = new Set(); // C2-01: registro cuja alteração guardada na fila é de outra aba: vale a base dela, não a desta
      try { const lb = JSON.parse(localStorage.getItem(BASE_KEY) || '{}'), lo = JSON.parse(localStorage.getItem(OUTBOX_KEY) || '{}'); if (lb && typeof lb === 'object') { all = Object.assign({}, BASE); Object.keys(lb).forEach(k => { if (!(k in BASE) && !(k in OUT) && lo && k in lo) { all[k] = lb[k]; foreign.add(k); } });
        Object.keys(BASE).forEach(k => { if (lo && k in lo && k in lb && lsGet(OWN_KEY)[k] !== SV.sid) { all[k] = lb[k]; foreign.add(k); } }); } } catch (e) {}
      localStorage.setItem(BASE_KEY, JSON.stringify(all));
      let bv = {}; try { const lv = JSON.parse(localStorage.getItem(BVER_KEY) || '{}'); Object.keys(all).forEach(k => { if (!foreign.has(k)) { if (typeof BVER[k] === 'number') bv[k] = BVER[k]; } else if (lv && typeof lv[k] === 'number') bv[k] = lv[k]; }); } catch (e) {}
      localStorage.setItem(BVER_KEY, JSON.stringify(bv)); // C2-01
    } catch (e) {}
  };
  const isObj = v => !!v && typeof v === 'object' && !Array.isArray(v);
  /* v66 · marca de versão do site: SID = este aparelho; VV = vetor que o servidor tinha na última leitura de cada registro; SENT = envio em voo
     (número e conteúdo), guardado no aparelho para sobreviver a fechar o app antes da resposta */
  const SV_KEY = 'ncperf_cf_sv';
  let SV = { sid: '', n: 0, vv: {}, sent: {}, ack: {} };
  try { const o = JSON.parse(localStorage.getItem(SV_KEY) || 'null'); if (o && typeof o === 'object') SV = Object.assign(SV, o); } catch (e) {}
  /* QA 11 · 2ª passada (C2-01): um número por abertura (aba) do app, nunca um por aparelho: duas abas do mesmo navegador dividem o localStorage e,
     com o mesmo número, o envio que não chegou de uma parecia confirmado pelo envio da outra (a fila era descartada). Cada envio guardado leva o seu (s) */
  { let r = ''; try { const a = new Uint32Array(2); crypto.getRandomValues(a); r = a[0].toString(36) + a[1].toString(36); } catch (e) { r = Math.random().toString(36).slice(2, 10); } SV.sid = 's' + Date.now().toString(36) + r; }
  SV.vv = isObj(SV.vv) ? SV.vv : {}; SV.sent = isObj(SV.sent) ? SV.sent : {}; SV.ack = isObj(SV.ack) ? SV.ack : {};
  /* C2-01: envio guardado antes da v66 (2ª passada), sem o número de quem enviou: não dá para saber de qual aba era; deixa de valer como prova de chegada */
  Object.keys(SV.sent).forEach(k => { if (!SV.sent[k] || !SV.sent[k].s) delete SV.sent[k]; }); Object.keys(SV.ack).forEach(k => { if (!SV.ack[k] || !SV.ack[k].s) delete SV.ack[k]; });
  /* a fila de envio tem prioridade sobre o vetor: sem espaço no aparelho, o vetor fica só na memória (e o envio confirmado guarda só um resumo) */
  const saveSV = () => { if (!canW()) return; if (typeof S !== 'undefined' && S.quota) { try { localStorage.removeItem(SV_KEY); } catch (e) {} return; } let all = SV;
    /* C2-01: preserva o envio em voo e a confirmação que OUTRA aba guardou para um registro que esta aba não enviou (como persistOut faz com a fila) */
    try { const o = JSON.parse(localStorage.getItem(SV_KEY) || 'null'); if (o && isObj(o.sent) && isObj(o.ack)) { const own = m => { const r = {}; Object.keys(m).forEach(k => { if (m[k] && m[k].s === SV.sid) r[k] = m[k]; }); return r; };
      all = Object.assign({}, SV, { sent: own(SV.sent), ack: own(SV.ack) }); // os desta aba valem pela memória; os de outra aba, pelo que está guardado
      Object.keys(o.sent).forEach(k => { const x = o.sent[k]; if (x && x.s && x.s !== SV.sid && !(k in all.sent) && !SV_DONE.has(k + '|' + x.s + '|' + x.n)) all.sent[k] = x; });
      Object.keys(o.ack).forEach(k => { const x = o.ack[k]; if (x && x.s && x.s !== SV.sid && (!all.ack[k] || (all.ack[k].n || 0) < (x.n || 0))) all.ack[k] = x; }); } } catch (e) {}
    try { localStorage.setItem(SV_KEY, JSON.stringify(all)); } catch (e) { try { localStorage.removeItem(SV_KEY); } catch (_) {} } };
  const SV_DONE = new Set(); // C2-01: envios de outra aba que esta aba já viu chegar (não voltam ao registro guardado)
  const svHash = t => { let h = 5381; const x = String(t); for (let i = 0; i < x.length; i++) h = ((h << 5) + h + x.charCodeAt(i)) | 0; return x.length + ':' + h; };
  /* fase n: saveSV() da abertura fica em boot() (só na aba que grava) */
  /* tira o vetor do documento que chegou do servidor (o app não vê) e devolve o vetor */
  const takeSV = d => { if (!d || !isObj(d.data) || !isObj(d.data._nc)) return {}; const v = isObj(d.data._nc.sv) ? d.data._nc.sv : {}; const o = Object.assign({}, d.data); delete o._nc; d.data = o; return v; };
  const svJoin = (a, b) => { const o = Object.assign({}, a || {}); Object.keys(b || {}).forEach(k => { o[k] = Math.max(o[k] || 0, b[k] || 0); }); const old = Date.now() - 30 * 864e5; Object.keys(o).forEach(k => { if (k !== SV.sid && o[k] < old) delete o[k]; }); return o; }; // C2-01: abertura sem envio há 30 dias sai do vetor
  // vazio (null, 0, '', [], {}) e ausente contam como a mesma coisa: o app cria o documento com esses valores-padrão ao gravar
  const nz = v => (v == null || v === 0 || v === '' || (Array.isArray(v) && !v.length) || (isObj(v) && !Object.keys(v).length)) ? null : v;
  const same = (a, b) => JSON.stringify(nz(a)) === JSON.stringify(nz(b));
  // lista (itens de uma refeição, atividades, pendências): fica o que o outro aparelho tem, menos o que este aparelho tirou, mais o que este aparelho pôs
  const jk = v => JSON.stringify(v);
  // QA 8 (C2-01): conta repetições (dois itens iguais são dois lançamentos); o que os dois aparelhos acrescentaram igual entra uma vez
  const ak = x => (x && x.src === 'Apple' && x.start) ? 'A|' + x.start + '|' + (x.min || 0) + '|' + (x.kcal || 0) : null; // mesma leitura do Apple
  function mergeArr(b, m, t) {
    b = Array.isArray(b) ? b : [];
    const cnt = a => { const c = new Map(); a.forEach(x => { const k = jk(x); c.set(k, (c.get(k) || 0) + 1); }); return c; };
    const cb = cnt(b), cm = cnt(m), ct = cnt(t), want = new Map();
    new Set([...cb.keys(), ...cm.keys(), ...ct.keys()]).forEach(k => { const nb = cb.get(k) || 0, nm = cm.get(k) || 0, nt = ct.get(k) || 0;
      want.set(k, Math.max(0, nb - Math.max(0, nb - nm) - Math.max(0, nb - nt)) + Math.max(0, nm - nb, nt - nb)); });
    // mesma atividade do Apple mudada nos dois aparelhos: vale a deste aparelho (como antes do QA 8), sem contar duas vezes
    const mAdd = new Set(m.filter(x => (cm.get(jk(x)) || 0) > (cb.get(jk(x)) || 0)).map(ak).filter(Boolean));
    const out = [], take = (x, mine) => { const k = jk(x), w = want.get(k) || 0; if (w <= 0) return; if (!mine && mAdd.has(ak(x)) && !cm.has(k)) return; out.push(x); want.set(k, w - 1); };
    t.forEach(x => take(x, false)); m.forEach(x => take(x, true));
    return out;
  }
  // QA 9 (P-01) · treino digitado em dois aparelhos: a lista de exercícios é juntada por exercício (nome do protocolo ou nome).
  // O que só um aparelho mexeu fica; exercício mexido nos dois: série a série (v65, abaixo).
  const exKey = e => String((e && (e.protoName || e.name)) || '').trim().toLowerCase();
  const nSets = e => ((e && e.sets) || []).filter(x => x && (x.kg != null || x.reps != null)).length;
  // v65 · QA 10 (P-01, C-09; R-01): mesmo exercício mexido nos dois aparelhos: junta SÉRIE A SÉRIE (antes ficava o lado com mais séries
  // e as do outro sumiam). Mesma série com valores diferentes: as duas ficam (a do outro aparelho no fim) e o app avisa. Igual ao NC_MERGE do index.html.
  const filledS = s => !!s && (s.kg != null || s.reps != null);
  const NOTES = [];
  /* 2ª passada QA 10 (C2-01; R-01, R-03): a lista gravada é compactada (a série tirada sai do meio), então a posição sozinha não diz qual
     série é qual. Cada lado é alinhado com a base (maior subsequência comum). Trecho que só um lado mexeu: vale esse lado. Trecho que os dois
     mexeram: do mesmo tamanho, série a série pela posição; de tamanhos diferentes, pela contagem (o que um tirou sai, o que um pôs entra).
     Mesma série mudada nos dois com valores diferentes: as duas ficam (a do outro aparelho no fim) e o app avisa. Igual ao cf-shim.js. */
  function mergeSets(b,m,t,name){const F=a=>(Array.isArray(a)?a:[]).filter(filledS);b=F(b);m=F(m);t=F(t);
    const sk=s=>JSON.stringify(Object.keys(s).sort().map(k=>[k,s[k]===undefined?null:s[k]]));const eq=(x,y)=>sk(x)===sk(y);const eqL=(X,Y)=>X.length===Y.length&&X.every((x,i)=>eq(x,Y[i]));
    const al=a=>{const n=b.length,k=a.length,L=[];for(let i=0;i<=n;i++)L.push(new Array(k+1).fill(0));
      for(let i=n-1;i>=0;i--)for(let j=k-1;j>=0;j--)L[i][j]=eq(b[i],a[j])?L[i+1][j+1]+1:Math.max(L[i+1][j],L[i][j+1]);
      const mp=new Array(n).fill(-1);let i=0,j=0;while(i<n&&j<k){if(eq(b[i],a[j])){mp[i]=j;i++;j++;}else if(L[i+1][j]>=L[i][j+1])i++;else j++;}return mp;};
    const cnt=a=>{const c=new Map();a.forEach(x=>{const k=sk(x);c.set(k,(c.get(k)||0)+1);});return c;};
    const both=(x,y)=>Object.assign({},y,x,{fail:!!(x.fail||y.fail)});
    const am=al(m),at=al(t),out=[],extra=[];let pb=-1,pm=-1,pt=-1,nn=0;
    const chunk=(ib,jm,jt)=>{const B=b.slice(pb+1,ib),M=m.slice(pm+1,jm),T=t.slice(pt+1,jt);
      if(eqL(M,B)){out.push(...T);return;}if(eqL(T,B)||eqL(M,T)){out.push(...M);return;}
      /* 3ª passada QA 10 (C3-05): série igual a uma da base em outra posição = a lista andou: vale a contagem */const sh=X=>X.some((x,i)=>!eq(x,B[i])&&B.some((z,j)=>j!==i&&eq(x,z)));if(M.length===B.length&&T.length===B.length&&!sh(M)&&!sh(T)){B.forEach((z,i)=>{const x=M[i],y=T[i];
        if(eq(x,z))out.push(y);else if(eq(y,z)||eq(x,y))out.push(x);else if(x.kg===y.kg&&x.reps===y.reps)out.push(both(x,y));else{out.push(x);extra.push(y);nn++;}});return;}
      const cb=cnt(B),cm=cnt(M),ct=cnt(T),want=new Map();
      new Set([...cb.keys(),...cm.keys(),...ct.keys()]).forEach(k=>{const nb=cb.get(k)||0,nm=cm.get(k)||0,nt=ct.get(k)||0;want.set(k,Math.max(0,nb-Math.max(0,nb-nm)-Math.max(0,nb-nt))+Math.max(0,nm-nb,nt-nb));});
      const mine=M.some(x=>{const k=sk(x);return (cm.get(k)||0)>Math.max(cb.get(k)||0,ct.get(k)||0);});const mNew=[];
      M.forEach(x=>{const k=sk(x),w=want.get(k)||0;if(w<=0)return;want.set(k,w-1);out.push(x);if((cm.get(k)||0)>(cb.get(k)||0))mNew.push(out.length-1);});
      T.forEach(y=>{const k=sk(y),w=want.get(k)||0;if(w<=0)return;want.set(k,w-1);const j=mNew.findIndex(i=>out[i].kg===y.kg&&out[i].reps===y.reps);
        if(j>=0){const i=mNew.splice(j,1)[0];out[i]=both(out[i],y);}else if(mine){extra.push(y);nn++;}else out.push(y);});};
    for(let i=0;i<b.length;i++)if(am[i]>=0&&at[i]>=0){chunk(i,am[i],at[i]);out.push(m[am[i]]);pb=i;pm=am[i];pt=at[i];}
    chunk(b.length,m.length,t.length);
    /* 3ª passada QA 10 (C3-05): nenhuma série fica mais vezes do que na junção das contagens (lista que andou nos dois lados não duplica) */
    const R=out.concat(extra),left=new Map(),gb=cnt(b),gm=cnt(m),gt=cnt(t);new Set([...gb.keys(),...gm.keys(),...gt.keys()]).forEach(k=>{const nb=gb.get(k)||0,nm=gm.get(k)||0,nt=gt.get(k)||0;left.set(k,Math.max(0,nb-Math.max(0,nb-nm)-Math.max(0,nb-nt))+Math.max(0,nm-nb,nt-nb));});
    const fin=R.filter(x=>{const k=sk(x);if(!left.has(k))return true;const w=left.get(k);if(w<=0)return false;left.set(k,w-1);return true;});nn=extra.filter(x=>fin.includes(x)).length;
    if(nn)NOTES.push({ex:name||'',n:nn});
    return fin;}
  function noteTxt() { if (!NOTES.length) return ''; const t = NOTES.map(x => (x.n === 1 ? '1 série' : x.n + ' séries') + ' do outro aparelho entrou no fim de ' + (x.ex || 'um exercício')).join('; '); NOTES.length = 0; return t + '. Confira e tire a repetida, se for o caso.'; }
  function mergeEx(b, m, t) {
    b = Array.isArray(b) ? b : []; const bm = new Map(b.map(e => [exKey(e), e])), tm = new Map(t.map(e => [exKey(e), e])), seen = new Set(), out = [];
    m.forEach(e => { const k = exKey(e), o = tm.get(k), bb = bm.get(k); seen.add(k);
      if (!o) { if (!bb || !same(e, bb)) out.push(e); return; }            // o outro aparelho tirou: só fica se este mexeu nele
      if (bb && same(e, bb)) { out.push(o); return; } if (bb && same(o, bb)) { out.push(e); return; }
      /* 2ª passada QA 10 (C2-04): campos do exercício um a um */ const keep = merge3(bb || {}, e, o, 0, null); keep.sets = mergeSets(bb && bb.sets, e.sets, o.sets, keep.name || keep.protoName);
      const md = (e.media || []).slice(); (o.media || []).forEach(x => { if (!md.some(y => jk(y) === jk(x))) md.push(x); }); if (md.length) keep.media = md;
      out.push(keep); });
    t.forEach(e => { const k = exKey(e); if (!seen.has(k) && !(bm.has(k) && same(e, bm.get(k)))) out.push(e); }); // o outro pôs ou mexeu e este não tem
    return out;
  }
  function merge3(base, mine, theirs, depth, lists) {
    if (!isObj(mine) || !isObj(theirs)) return mine;
    base = isObj(base) ? base : {}; const out = {}; let wsum = false;
    new Set(Object.keys(mine).concat(Object.keys(theirs))).forEach(k => {
      const m = mine[k], t = theirs[k], b = base[k];
      if (same(m, b)) { if (k in theirs) out[k] = t; }                                   // este aparelho não mexeu: vale o servidor
      else if (same(t, b)) { if (k in mine) out[k] = m; }                                 // só este aparelho mexeu
      else if (lists === true && k === 'water' && typeof m === 'number' && typeof t === 'number') { out[k] = m; wsum = true; } // C3-03: água pela lista de lançamentos (abaixo)
      else if (depth > 0 && isObj(m) && isObj(t)) out[k] = merge3(b, m, t, depth - 1, lists);    // os dois mexeram: desce um nível
      else if (lists === 'wk' && k === 'exercises' && Array.isArray(m) && Array.isArray(t)) out[k] = mergeEx(b, m, t); // treino: junta por exercício
      else if (lists && (Array.isArray(m) || m === undefined) && (Array.isArray(t) || t === undefined) && (Array.isArray(m) || Array.isArray(t))) { const r = mergeArr(b, m || [], t || []); if (r.length || k in mine) out[k] = r; } // lista: junta item a item
      else if (k in mine) out[k] = m;                                                     // mesmo campo nos dois: vale o deste aparelho (como antes)
    });
    // 3ª passada QA 10 (C3-03): água = a deste aparelho + o que a lista juntada tem a mais que a deste (repetir a junção, como na resposta perdida, não soma de novo)
    if (lists === true && typeof out.water === 'number' && Array.isArray(out.waterLog)) { const sm = a => (Array.isArray(a) ? a : []).reduce((s, x) => s + (Number(x && x.ml) || 0), 0); const src = !wsum && same(mine.water, base.water) && ('water' in theirs) ? theirs : mine; if (typeof src.water === 'number') out.water = Math.max(0, src.water + sm(out.waterLog) - sm(src.waterLog)); } // (também quando só um lado mudou a água)
    return out;
  }
  /* 2ª passada QA 10 (C2-09): Ajustes de dois aparelhos: o número do relatório é o maior dos dois e a lista de emitidos soma as duas (NNN/AAAA não repete) */
  function fixSettings(out,mine,theirs){if(!out||typeof out!=='object')return out;const sq=x=>x&&x.year?Number(x.year)*100000+(Number(x.n)||0):0;
    [mine,theirs].forEach(s=>{const q=s&&s.repSeq;if(sq(q)>sq(out.repSeq))out.repSeq=JSON.parse(JSON.stringify(q));});
    const seen=new Set();const L=[].concat((theirs&&theirs.repLog)||[],(mine&&mine.repLog)||[]).filter(x=>{if(!x||!x.year)return false;const k=JSON.stringify(x);if(seen.has(k))return false;seen.add(k);return true;});
    if(L.length)out.repLog=L.sort((a,b)=>sq(a)-sq(b)||String(a.at||'').localeCompare(String(b.at||''))).slice(-200);return out;}
  const GONE = new Set(); // caminhos que esta aba acabou de enviar: saem do aparelho
  /* C2-01: só sai da fila guardada se ela ainda tem o que esta aba deixou (senão é alteração de outra aba, que continua guardada) */
  const mine = p => lsGet(OWN_KEY)[p] === SV.sid;
  /* ANC = versões por que a alteração desta aba passou (as gravadas na fila guardada e as de outra aba que ela juntou). Se o servidor já tem uma delas
     (enviada por esta ou por outra aba, com a resposta perdida ou ainda a caminho), a junção usa essa versão como base: sem ela, o que esta aba tirou
     depois (e que a outra aba enviou antes) voltava, ou a série mudada ficava duas vezes */
  const ANC = {};
  const ancAdd = (p, j, bv, t) => { if (j == null || j === 'null') return; const a = ANC[p] || (ANC[p] = []), v = bv != null ? bv : (BVER[p] || 0), l = a[a.length - 1]; if (l && l.j === j) { l.bv = Math.max(l.bv || 0, v); return; } a.push({ h: svHash(j), j, bv: v, t: t != null ? t : Date.now() }); if (a.length > 8) a.shift(); }; // bv = versão do servidor da base quando a versão entrou
  /* (sem uso) */ const listsOf = o => { const r = new Map(); const walk = (x, k) => { if (Array.isArray(x)) x.forEach((e, i) => { if (isObj(e) && (e.name || e.protoName)) walk(e, k + '[' + (e.protoName || e.name) + ']'); else { const kk = k + '#' + JSON.stringify(e); r.set(kk, (r.get(kk) || 0) + 1); } }); else if (isObj(x)) Object.keys(x).forEach(c => walk(x[c], k + '.' + c)); }; walk(o, ''); return r; };
  const contains = (a, b) => { const A = listsOf(a), B = listsOf(b); for (const [k, n] of B) if ((A.get(k) || 0) < n) return false; return true; }; // as listas de a contêm as de b
  function lineBase(p, sv) {
    const A = ANC[p]; if (!A || !A.length) return null; let st = {}; try { st = JSON.parse(localStorage.getItem(SV_KEY) || '{}') || {}; } catch (e) {}
    const ev = [SV.sent[p], SV.ack[p], (st.sent || {})[p], (st.ack || {})[p]].filter(e => e && e.s && (sv[e.s] || 0) >= e.n);
    let best = -1; const bv = BVER[p] || 0; ev.forEach(e => { const h = e.h || svHash(e.c); for (let i = A.length - 1; i > best; i--) if (A[i].h === h && (A[i].bv || 0) >= bv && (A[i].t || 0) <= e.n) { best = i; break; } }); // versão posterior à base atual e anterior ao envio (a mesma alteração refeita depois não conta: C2-02)
    let k = -1; if (BASE[p] != null) { const bj = JSON.stringify(BASE[p]); for (let i = A.length - 1; i >= 0; i--) if (A[i].j === bj) { k = i; break; } } // a base atual já é uma versão desta alteração: só vale outra mais nova
    if (best < 0 || best <= k) return null; const L = JSON.parse(A[best].j); if (BASE[p] != null && same(L, BASE[p])) return null; return L;
  }
  const ANC_KEY = 'ncperf_cf_anc'; // as versões por que passou cada alteração guardada (para a aba que a assumir)
  const setOwn = all => { if (!canW()) return; try { const ow = lsGet(OWN_KEY), o = {}; Object.keys(all).forEach(p => { o[p] = (p in OUT) ? SV.sid : ow[p]; }); localStorage.setItem(OWN_KEY, JSON.stringify(o)); } catch (e) {}
    try { const an = lsGet(ANC_KEY), o = {}; Object.keys(all).forEach(p => { const x = (p in OUT) ? ANC[p] : an[p]; if (x) o[p] = x; }); localStorage.setItem(ANC_KEY, JSON.stringify(o)); } catch (e) {} };
  const goneIf = (p, sj, ver) => { if (!canW()) return; const lo = lsGet(OUTBOX_KEY)[p]; const lj = lo === undefined ? null : JSON.stringify(lo); if (lo === undefined || (sj !== undefined && lj === sj) || (mine(p) && lj === LASTP[p])) { GONE.add(p); return; } // o que está guardado é o que chegou ao servidor: sai (seja de que aba for)
    /* a alteração guardada é de outra aba e veio desta (que acabou de ser enviada): a base dela passa a ser o que o servidor acabou de aceitar */
    if (sj !== undefined && sj === LASTP[p]) { try { const lb = lsGet(BASE_KEY), lv = lsGet(BVER_KEY); lb[p] = JSON.parse(sj); lv[p] = ver; localStorage.setItem(BASE_KEY, JSON.stringify(lb)); localStorage.setItem(BVER_KEY, JSON.stringify(lv)); } catch (e) {} } };
  function adopt(path) {
    const lo = lsGet(OUTBOX_KEY)[path]; if (lo === undefined || lo === null) return false;
    const j = JSON.stringify(lo); if (mine(path) && (j === LASTP[path] || (OUT[path] !== undefined && j === JSON.stringify(OUT[path])))) { LASTP[path] = j; const lv = lsGet(BVER_KEY)[path]; if (OUT[path] !== undefined && typeof lv === 'number' && lv > (BVER[path] || 0)) { const lb = lsGet(BASE_KEY)[path]; if (lb !== undefined) { BASE[path] = lb; BVER[path] = lv; S.ver[path] = Math.max(S.ver[path] || 0, lv); } } return false; } // mesma alteração: fica a base mais nova
    const lists = /^days\//.test(path) || (/^workouts\//.test(path) && 'wk'), prev = S.docs[path];
    if (OUT[path] === null) return false; // esta aba tem uma exclusão pendente: fica
    /* esta aba mexeu no registro depois da última gravação na fila guardada: junta as duas; senão, a da outra aba (que já contém a desta) vale inteira, com a base dela */
    if (OUT[path] !== undefined && LASTP[path] != null && JSON.stringify(OUT[path]) !== LASTP[path]) { const m = merge3(JSON.parse(LASTP[path]), OUT[path], lo, 2, lists); if (path === 'settings/main') fixSettings(m, OUT[path], lo); OUT[path] = m; noteTxt(); }
    else if (OUT[path] !== undefined) { OUT[path] = clone(lo); const lb = lsGet(BASE_KEY)[path], lv = lsGet(BVER_KEY)[path]; if (lb !== undefined) { BASE[path] = lb; if (typeof lv === 'number') { BVER[path] = lv; S.ver[path] = Math.max(S.ver[path] || 0, lv); } else delete BVER[path]; } }
    else { /* esta aba não tinha nada na fila: a alteração da outra aba entra sobre o que esta aba conhece do servidor (a base de cada uma pode ser outra) */
      const lb = lsGet(BASE_KEY)[path], lv = lsGet(BVER_KEY)[path], myv = S.ver[path] || 0;
      if (lb !== undefined && typeof lv === 'number' && lv > myv) { OUT[path] = clone(lo); BASE[path] = lb; BVER[path] = lv; S.ver[path] = Math.max(S.ver[path] || 0, lv); } // a outra aba conhece versão mais nova
      else { const x = merge3(lb === undefined ? prev : lb, lo, prev, 2, lists); if (path === 'settings/main' && isObj(x)) fixSettings(x, lo, prev); noteTxt(); OUT[path] = clone(x); BASE[path] = prev === undefined ? null : clone(prev); BVER[path] = myv; }
    }
    if (!(path in VIEW)) VIEW[path] = prev === undefined ? null : clone(prev); // a próxima gravação do app é juntada com esta versão
    { const sa = lsGet(ANC_KEY)[path]; if (Array.isArray(sa)) sa.forEach(x => { if (x && x.j) ancAdd(path, x.j, x.bv, x.t); }); } ancAdd(path, j); S.docs[path] = clone(OUT[path]); LASTP[path] = j; MERGED.add(path); return true; // a base vai para o aparelho junto com a fila (persistOut)
  }
  /* C2-01: antes de ler o servidor e antes de enviar, a fila desta aba é conferida com a guardada: se outra aba juntou a alteração desta (e talvez já
     enviou e tirou da fila), esta aba não reenvia a versão velha dela (que faria voltar o que a outra mudou depois, ou repetir uma série) */
  function refreshOut(p) {
    if (S.quota || OUT[p] === undefined || OUT[p] === null) return false;
    const lo = lsGet(OUTBOX_KEY)[p];
    if (lo !== undefined && mine(p) && JSON.stringify(lo) === LASTP[p]) { const lv = lsGet(BVER_KEY)[p]; if (typeof lv === 'number' && lv > (BVER[p] || 0)) { const lb = lsGet(BASE_KEY)[p]; if (lb !== undefined) { BASE[p] = lb; BVER[p] = lv; S.ver[p] = Math.max(S.ver[p] || 0, lv); } } return false; } // outra aba enviou esta alteração: base nova
    if (lo === undefined && LASTP[p] === JSON.stringify(OUT[p])) { delete OUT[p]; delete BASE[p]; delete LASTP[p]; delete ANC[p]; return true; } // outra aba enviou a alteração desta
    return adopt(p);
  }
  function persistOut() { if (!canW()) return; // fase n (decisão 4)
    { let ad = false; Object.keys(OUT).forEach(p => { if (OUT[p] !== null && !GONE.has(p) && refreshOut(p)) ad = true; }); if (ad) setTimeout(emit, 0); } // C2-01: alteração de outra aba no mesmo registro (ou já enviada por ela)
    GONE.forEach(p => { delete LASTP[p]; }); Object.keys(ANC).forEach(p => { if (!(p in OUT)) delete ANC[p]; }); Object.keys(OUT).forEach(p => { LASTP[p] = JSON.stringify(OUT[p]); ancAdd(p, LASTP[p]); });
    // preserva o que outra aba deixou na fila do aparelho e esta aba não conhece
    let all = OUT;
    try { const ls = JSON.parse(localStorage.getItem(OUTBOX_KEY) || '{}'); if (ls && typeof ls === 'object') { all = Object.assign({}, OUT); Object.keys(ls).forEach(k => { if (!(k in OUT) && !GONE.has(k)) all[k] = ls[k]; }); } } catch (e) {}
    GONE.clear();
    const txt = JSON.stringify(all);
    try { localStorage.setItem(OUTBOX_KEY, txt); S.quota = false; setOwn(all); saveBase(); return; } catch (e) { console.warn('fila de envio não coube no aparelho; descartando o cache local', e); }
    try { S.noCache = true; localStorage.removeItem(CACHE_KEY); localStorage.setItem(OUTBOX_KEY, txt); S.quota = false; setOwn(all); saveBase(); }
    catch (e) { S.quota = true; console.warn('fila de envio sem espaço no aparelho', e); }
  }
  let saveT = null;
  /* QA 11 · 2ª passada (C2-03): o envio confirmado só sai da fila com o cache do aparelho já gravado (fechar o app nos 800 ms seguintes e reabrir sem
     rede abria o cache de antes do envio: número do relatório repetido, treino sem as últimas séries) */
  function saveCacheNow() {
    if (S.noCache || !canW()) return; clearTimeout(saveT);
    try { localStorage.setItem(CACHE_KEY, cacheTxt()); }
    catch (e) { console.warn('cache local cheio; a fila de envio tem prioridade', e); S.noCache = true; try { localStorage.removeItem(CACHE_KEY); } catch (_) {} }
  }
  /* C2-03 com duas abas: o cache do aparelho é um só; uma aba que ainda não leu o servidor gravava por cima o cache mais novo da outra. Agora, registro a
     registro, fica a versão mais nova do servidor entre a desta aba e a guardada (o que está na fila desta aba vale pela memória) */
  /* C2-03: a fila também sai na leitura (o envio chegou e a resposta se perdeu; ou outra aba o viu chegar): o cache leva antes a versão do servidor */
  function cacheWith(p, data, ver) { if (S.noCache || !canW()) return; const k = S.docs[p], kv = S.ver[p], had = p in S.docs; if (data == null) delete S.docs[p]; else S.docs[p] = data; S.ver[p] = ver;
    try { saveCacheNow(); } finally { if (had) S.docs[p] = k; else delete S.docs[p]; S.ver[p] = kv; } }
  function cacheTxt() {
    let docs = S.docs, ver = S.ver, since = S.since;
    try { const c = JSON.parse(localStorage.getItem(CACHE_KEY) || 'null'); if (c && isObj(c.docs) && isObj(c.ver)) { docs = Object.assign({}, S.docs); ver = Object.assign({}, S.ver);
      Object.keys(c.ver).forEach(p => { if ((c.ver[p] || 0) > (ver[p] || 0) && !(p in OUT)) { if (p in c.docs) docs[p] = c.docs[p]; else delete docs[p]; ver[p] = c.ver[p]; } });
      since = Math.max(S.since || 0, c.since || 0); } } catch (e) {}
    return JSON.stringify({ docs, since, ver });
  }
  function saveCache() {
    if (S.noCache || !canW()) return;
    clearTimeout(saveT); saveT = setTimeout(() => {
      if (!canW()) return; try { localStorage.setItem(CACHE_KEY, cacheTxt()); }
      catch (e) { console.warn('cache local cheio; a fila de envio tem prioridade', e); S.noCache = true; try { localStorage.removeItem(CACHE_KEY); } catch (_) {} persistOut(); }
    }, 800);
  }

  function emit() {
    S.listeners.forEach(fn => { try { fn(); } catch (e) { console.warn(e); } });
    Object.keys(VIEW).forEach(p => { if (!BUSY[p]) delete VIEW[p]; }); // sem gravação em curso, o app aceitou a versão juntada
    Object.keys(S.docs).forEach(p => { if (!BUSY[p]) APPV[p] = S.docs[p]; }); Object.keys(APPV).forEach(p => { if (!BUSY[p] && !(p in S.docs)) delete APPV[p]; }); // fase n
  }

  const MERGED = new Set();
  /* QA 7, 2ª passada (C2-01): o app ignora o que chega do banco enquanto tem gravação em curso no mesmo documento. Se nesse meio-tempo
     houve junção, a gravação seguinte do app ainda vem SEM os campos do outro aparelho e os apagaria. VIEW guarda o documento como o app o
     conhecia; a gravação seguinte é rebaseada sobre o documento juntado (só o que o app mudou desde VIEW entra por cima). */
  const VIEW = {}, BUSY = {};
  const APPV = {}; // fase n (decisão 4): a versão de cada registro que o app desta aba tem (gravou ou recebeu)
  async function pull() {
    { let rf = false; Object.keys(OUT).forEach(p => { if (refreshOut(p)) rf = true; });
      /* fase n (decisão 4): o que outra aba deixou na fila do aparelho e esta (a que grava) não tem na memória entra agora (troca de vez apertada) */
      if (canW()) { const lo = lsGet(OUTBOX_KEY); Object.keys(lo).forEach(p => { if (p in OUT) return; if (lo[p] === null) { OUT[p] = null; rf = true; } else if (adopt(p)) rf = true; }); } if (rf) { saveBase(); setTimeout(emit, 0); } } // C2-01 (duas abas)
    const j = await call('GET', '/docs?since=' + S.since);
    if (!j || !Array.isArray(j.docs)) throw err('bad_response', 'Resposta inesperada do servidor');
    let changed = false;
    for (const d of j.docs) {
      const sv = takeSV(d);
      if (refreshOut(d.path)) saveBase(); // C2-01 (duas abas): a fila e a base podem ter mudado em outra aba durante a leitura
      if ((S.ver[d.path] || 0) > d.updated) continue; // já temos versão mais nova (gravada daqui)
      SV.vv[d.path] = sv;
      { const ps = SV.sent[d.path], pa = SV.ack[d.path], my = r => (r && r.s && sv[r.s]) || 0; // C2-01: o número de quem enviou (esta ou outra aba)
        /* fase n (decisão 4): o envio em voo da aba que gravava antes chegou: vale como base (ou, igual à fila, a fila sai), como o envio desta aba */
        { const fs = SV.fs && SV.fs[d.path]; if (fs && my(fs) > fs.n) { delete SV.fs[d.path]; saveSV(); } /* a mesma aba enviou outra depois (e essa chegou): esta não vale mais como prova */ else if (fs && my(fs) === fs.n) { delete SV.fs[d.path]; if (OUT[d.path] !== undefined && OUT[d.path] !== null) { if (same(OUT[d.path], JSON.parse(fs.c))) { cacheWith(d.path, d.data, d.updated); const oj = JSON.stringify(OUT[d.path]); delete OUT[d.path]; delete BASE[d.path]; goneIf(d.path, oj); persistOut(); saveBase(); } else { BASE[d.path] = JSON.parse(fs.c); BVER[d.path] = d.updated; saveBase(); } } saveSV(); } }
        /* v66: o envio pendente chegou ao servidor (a resposta é que se perdeu): a base passa a ser o que foi enviado */
        if (ps && my(ps) >= ps.n) { SV_DONE.add(d.path + '|' + ps.s + '|' + ps.n); delete SV.sent[d.path]; if (OUT[d.path] !== undefined && OUT[d.path] !== null) { if (same(OUT[d.path], JSON.parse(ps.c))) { cacheWith(d.path, d.data, d.updated); const oj = JSON.stringify(OUT[d.path]); delete OUT[d.path]; delete BASE[d.path]; goneIf(d.path, oj); persistOut(); saveBase(); } else { BASE[d.path] = JSON.parse(ps.c); BVER[d.path] = d.updated; saveBase(); } } saveSV(); }
        /* o app reabriu e regravou o que já tinha sido enviado e confirmado (cache antigo): o servidor já contém esse envio; nada a juntar */
        /* C2-02: só quando a versão que este aparelho conhece é anterior a esse envio (cache antigo); se ele já leu uma versão posterior (o outro desfez e
           este refez a mesma mudança), a fila é uma alteração nova e é juntada */
        else if (pa && my(pa) >= pa.n && pa.u != null && (S.ver[d.path] || 0) < pa.u && OUT[d.path] !== undefined && OUT[d.path] !== null && pa.h === svHash(JSON.stringify(OUT[d.path]))) { cacheWith(d.path, d.data, d.updated); const oj = JSON.stringify(OUT[d.path]); delete OUT[d.path]; delete BASE[d.path]; goneIf(d.path, oj); persistOut(); saveBase(); } }
      if (OUT[d.path] !== undefined) {                // edição local ainda não enviada: junta com o que o servidor tem de novo
        if (typeof BVER[d.path] === 'number' && d.updated < BVER[d.path]) { S.ver[d.path] = BVER[d.path]; continue; } // C2-01: leitura mais velha que a base (outra aba já enviou depois): a nova vem na próxima
        S.ver[d.path] = d.updated;                    // versão do servidor que este aparelho leu: vai como "base" no envio (C2-02)
        // v65 · QA 10 C-10: sem base guardada (aparelho sem espaço), junta com base vazia: nada do servidor se perde
        if (OUT[d.path] !== null && d.data != null && same(d.data, BASE[d.path]) && BVER[d.path] !== d.updated) { BVER[d.path] = d.updated; saveBase(); } // C2-01: a base é esta versão
        if (OUT[d.path] !== null && d.data != null) { const lb = lineBase(d.path, sv); if (lb) { BASE[d.path] = lb; saveBase(); } } // C2-01 (duas abas): o servidor já tem uma versão desta alteração
        if (OUT[d.path] !== null && d.data != null && !same(d.data, BASE[d.path])) {
          const m = merge3(BASE[d.path], OUT[d.path], d.data, 2, /^days\//.test(d.path) || (/^workouts\//.test(d.path) && 'wk'));
          if (d.path === 'settings/main') fixSettings(m, OUT[d.path], d.data); // C2-09
          if (!(d.path in VIEW)) VIEW[d.path] = clone(OUT[d.path]);
          OUT[d.path] = m; S.docs[d.path] = clone(m); BASE[d.path] = clone(d.data); BVER[d.path] = d.updated; persistOut(); saveBase(); changed = true; MERGED.add(d.path);
          { const nt = noteTxt(); if (nt) setTimeout(() => { try { if (typeof toast === 'function') toast(nt, 9000); } catch (_) {} }, 0); }
        }
        continue;
      }
      S.ver[d.path] = d.updated;
      if (!(d.path in VIEW) && d.data != null && !same(S.docs[d.path], d.data)) VIEW[d.path] = S.docs[d.path] === undefined ? null : clone(S.docs[d.path]); // 3ª passada QA 10: o app ainda não viu esta versão (null: o app não tinha o registro)
      if (d.data == null) delete S.docs[d.path]; else S.docs[d.path] = d.data;
      changed = true;
      if (d.updated > S.since) S.since = d.updated;
    }
    saveSV();
    if (changed) saveCacheNow(); // C2-03: na hora, não 800 ms depois
    return changed;
  }

  /* QA 7, 2ª passada (C2-02): o envio leva a versão do servidor que este aparelho leu ("base"). Se outro aparelho gravou entre a leitura
     e o envio, o servidor recusa (409 "conflict") sem gravar; o aparelho lê de novo, junta e reenvia. Versão 66: o envio vai sempre com a
     "base" (o envio sem base depois de duas recusas gravava por cima do outro aparelho); cada volta junta com o mais novo, então a fila anda. */
  const CONFL = {};
  async function flushOutbox() {
    let conflict = false;
    for (const path of Object.keys(OUT)) { if (!canW()) break; // fase n (decisão 4): perdeu a vez; a fila fica no aparelho para a aba que grava
      if (refreshOut(path)) { saveBase(); setTimeout(emit, 0); } // C2-01 (duas abas)
      const v = OUT[path]; if (v === undefined) continue;
      const sent = JSON.stringify(v);
      let svec = null;
      try {
        let body = sent;
        if (v !== null) { SV.n = Math.max((SV.n || 0) + 1, Date.now()); svec = svJoin(SV.vv[path], { [SV.sid]: SV.n }); body = JSON.stringify(Object.assign(JSON.parse(sent), { _nc: { sv: svec } })); SV.sent[path] = { s: SV.sid, n: SV.n, c: sent }; saveSV(); }
        /* v66: sempre com a base (o envio sem base podia gravar por cima do outro aparelho); a recusa 409 faz ler, juntar e reenviar */
        const j = v === null ? await call('DELETE', '/docs?path=' + encodeURIComponent(path))
          : await call('PUT', '/docs?path=' + encodeURIComponent(path) + '&base=' + (S.ver[path] || 0), body, { 'Content-Type': 'application/json' });
        if (!canW()) break; // fase n: perdeu a vez durante o envio: a resposta vale como perdida (a aba que assumiu acha o envio pelo vetor)
        S.ver[path] = j.updated; delete CONFL[path]; if (svec) { SV.vv[path] = svec; SV.ack[path] = { s: SV.sid, n: svec[SV.sid], h: svHash(sent), u: j.updated }; { const ks = Object.keys(SV.ack); if (ks.length > 60) ks.sort((x, y) => SV.ack[x].n - SV.ack[y].n).slice(0, ks.length - 60).forEach(k => delete SV.ack[k]); } delete SV.sent[path]; saveSV(); }
        if (JSON.stringify(OUT[path]) === sent) { delete OUT[path]; delete BASE[path]; goneIf(path, sent, j.updated); saveCacheNow(); persistOut(); saveBase(); }
        else if (OUT[path] !== undefined && v !== null) { BASE[path] = JSON.parse(sent); BVER[path] = j.updated; saveBase(); } // editado de novo durante o envio: a base passa a ser o que o servidor acabou de aceitar
      } catch (e) {
        if (e.code === 'conflict') { CONFL[path] = (CONFL[path] || 0) + 1; conflict = true; S.since = Math.min(S.since, S.ver[path] || 0); continue; } // C2-01 (duas abas)
        if (e.code !== 'invalid_argument') throw e;
        // o servidor recusou este registro (caminho inválido ou grande demais): sai da fila, mas o usuário é avisado
        if (JSON.stringify(OUT[path]) === sent) { delete OUT[path]; delete BASE[path]; goneIf(path, sent); persistOut(); saveBase(); }
        console.warn('registro recusado pelo servidor', path, e);
        // v60 · M-06 (regra R-07): o aviso diz o registro como o app mostra ("o Treino E de 25/11"), nunca o caminho do banco
        try { if (typeof toast === 'function') toast('O site não aceitou gravar ' + (typeof window.recLabel === 'function' ? window.recLabel(path) : 'um registro') + (/grande demais/i.test(String(e.message || '')) ? ' (ficou grande demais)' : '') + '. O que está na tela não foi para o site: exporte um backup em Dados › Backup e recuperação.', 7000); } catch (_) {}
      }
    }
    saveCache();
    return conflict;
  }

  let syncing = null;
  function sync() {
    if (syncing) return syncing;
    syncing = (async () => {
      if (!canW()) { mirror(); paint(); return; } // fase n (decisão 4): aba só de leitura espelha a cópia do aparelho
      let pulled = false, changed = false, bad = null;
      // QA 7 (P-02): sempre LÊ o servidor antes de enviar. O que outro aparelho gravou entra na junção e não é apagado pelo envio;
      // se a leitura falhar, nada é enviado nesta volta (a fila continua guardada no aparelho).
      try { changed = await pull(); pulled = true; } catch (e) { bad = e; console.warn('sync', e); }
      if (pulled && canW()) { S.synced = true; try { for (let i = 0; i < 3 && await flushOutbox(); i++) { if (await pull()) changed = true; } } catch (e) { bad = e; } }
      S.srvErr = bad ? (bad.code || 'erro') : '';
      if (pulled) { const was = S.stale; S.stale = false; if (changed || !S.ready || was) { S.ready = true; emit(); } }
      else if (!S.ready && Object.keys(S.docs).length) { S.ready = true; S.stale = true; emit(); } // servidor fora: abre a cópia do aparelho, avisando
      paint();
    })().finally(() => { syncing = null; });
    return syncing;
  }
  let started = false;
  function schedule() { started = true; clearInterval(S.timer); S.timer = setInterval(() => { if (document.visibilityState === 'visible') sync(); }, 12000); }
  document.addEventListener('visibilitychange', () => { if (started && document.visibilityState === 'visible') sync(); });
  window.addEventListener('online', () => { if (started) sync(); });
  window.addEventListener('pagehide', () => { try { saveCacheNow(); } catch (e) {} }); // C2-03
  /* fase n (decisão 4): aba só de leitura acompanha a cópia do aparelho que a aba que grava atualiza */
  window.addEventListener('storage', e => { try { if (started && (e.key === CACHE_KEY || e.key === OUTBOX_KEY || e.key === null) && !canW()) mirror(); } catch (_) {} });
  window.addEventListener('focus', () => { if (started) sync(); });

  /* Aviso na barra de sincronização do app (#syncBar). Só fala quando há problema; some sozinho quando normaliza. */
  function message() {
    const n = queued(); const pend = n ? ' ' + n + (n === 1 ? ' alteração guardada' : ' alterações guardadas') + ' neste aparelho, aguardando envio.' : '';
    if (S.authErr) return { text: 'Sessão expirada. Entre de novo para sincronizar.' + pend, act: 'Entrar de novo', fn: () => location.reload() };
    if (S.quota) return { text: 'Este aparelho está sem espaço para guardar as alterações pendentes (' + n + '). Não feche esta página até a sincronização voltar.' };
    if (S.srvErr === 'offline') return { text: (S.ready ? 'Sem conexão: usando a cópia deste aparelho.' : 'Sem conexão com o servidor: seus dados ainda não foram carregados.') + pend, act: 'Tentar de novo', fn: () => sync() };
    if (S.srvErr === 'not_json') return { text: 'O site respondeu com uma página no lugar dos dados (login vencido ou Wi-Fi pedindo aceite). Entre de novo ou aceite o Wi-Fi.' + pend, act: 'Abrir de novo', fn: () => location.reload() };
    if (S.srvErr) return { text: (S.ready ? 'Servidor fora do ar: usando a cópia deste aparelho.' : 'Servidor fora do ar: não foi possível ler seus dados. Nada será gravado até voltar.') + pend, act: 'Tentar de novo', fn: () => sync() };
    return null;
  }
  function paint() {
    try { if (typeof window.renderCtxBar === 'function') window.renderCtxBar(); } catch (_) {} // C2-08: a barra de contexto do app acompanha o estado da sincronização
    try {
      const bar = document.getElementById('syncBar'), txt = document.getElementById('syncTxt'); if (!bar || !txt) return;
      const m = message(); let a = document.getElementById('syncAct');
      if (!m) {
        if (bar.dataset.cf) { delete bar.dataset.cf; if (a) a.remove(); bar.className = 'ok'; txt.textContent = 'Sincronizado na nuvem'; setTimeout(() => { if (!bar.dataset.cf) bar.hidden = true; }, 3000); }
        return;
      }
      bar.dataset.cf = '1'; bar.hidden = false; bar.className = 'warn'; txt.textContent = m.text;
      if (m.act) { if (!a) { a = document.createElement('button'); a.id = 'syncAct'; a.type = 'button'; a.className = 'btn xs'; bar.appendChild(a); } a.textContent = m.act; a.onclick = m.fn; }
      else if (a) a.remove();
    } catch (e) {}
  }
  /* fase n · decisão 5: o número do relatório é reservado no servidor (registro repnum/AAAA-NNN criado só se ainda não existe: "base=0");
     'taken' = outro aparelho já levou esse número; qualquer outra falha = sem confirmação (o relatório sai provisório) */
  async function claimNum(y, n, info) { if (!canW()) return 'ro'; const path = 'repnum/' + y + '-' + String(n).padStart(3, '0');
    try { await call('PUT', '/docs?path=' + encodeURIComponent(path) + '&base=0', JSON.stringify(Object.assign({ n, year: y, at: new Date().toISOString() }, info || {})), { 'Content-Type': 'application/json' }); return 'ok'; }
    catch (e) { return e && e.code === 'conflict' ? 'taken' : ((e && e.code) || 'erro'); } }
  const NCS = { ver: 'shim 2026-11-30 v66b', claimNum, fnVer: '', problem: () => !!message(), paint, localMsg: '', stage: (p, d) => { try { stage(p, clone(d)); } catch (e) { console.warn('fila', e); } },
    // v58: versões anteriores guardadas pelo site (30 dias) para "Recuperar treino" em Ajustes
    hist: async col => { const j = await call('GET', '/hist?col=' + encodeURIComponent(col)); return (j && Array.isArray(j.versions)) ? j.versions.map(x => { if (x && isObj(x.data) && x.data._nc) { const o = Object.assign({}, x.data); delete o._nc; return Object.assign({}, x, { data: o }); } return x; }) : []; }, state: () => ({ ready: S.ready, synced: S.synced, stale: S.stale, authErr: S.authErr, srvErr: S.srvErr, quota: S.quota, queued: queued(), docs: Object.keys(S.docs).length, hadCache: HAD_CACHE }) };
  Object.defineProperty(NCS, 'aiTimeout', { get: () => AI_TIMEOUT, set: v => { AI_TIMEOUT = Math.max(50, Number(v) || 180000); } });
  window.ncSync = NCS;
  window.addEventListener('DOMContentLoaded', () => paint());

  function snapOf(col, order, lim) {
    let list = Object.entries(S.docs).filter(([p]) => p.startsWith(col + '/') && p.indexOf('/', col.length + 1) < 0)
      .map(([p, d]) => ({ id: p.slice(col.length + 1), d }));
    if (order) list.sort((a, b) => String((b.d || {})[order.f] ?? '').localeCompare(String((a.d || {})[order.f] ?? '')) * (order.dir === 'asc' ? -1 : 1));
    if (lim) list = list.slice(0, lim);
    return { docs: list.map(x => ({ id: x.id, data: () => clone(x.d) })), size: list.length, empty: !list.length };
  }

  function query(col, order, lim) {
    return {
      orderBy(f, dir) { return query(col, { f, dir: dir || 'asc' }, lim); },
      limit(n) { return query(col, order, n); },
      async get() { await sync(); return snapOf(col, order, lim); },
      onSnapshot(cb) {
        const fn = () => cb(snapOf(col, order, lim));
        S.listeners.add(fn);
        if (S.ready) setTimeout(fn, 0);
        return () => S.listeners.delete(fn);
      }
    };
  }

  /* 3ª passada QA 10: a parte síncrona da gravação (junção com o que o app ainda não viu, base, fila no aparelho). O app chama também quando já há
     uma gravação do mesmo registro em curso, para a alteração não ficar só na memória */
  function stage(path, data) { if (!canW()) return; // fase n (decisão 4): aba só de leitura não põe nada na fila
    refreshOut(path); if (OUT[path] === undefined) { delete ANC[path]; adopt(path); } // C2-01: alteração de outra aba no mesmo registro que esta aba ainda não conhece (entra pela junção com VIEW, abaixo)
    APPV[path] = clone(data); // fase n
    if (path in VIEW) { const raw = clone(data); if (S.docs[path] !== undefined) data = merge3(VIEW[path], data, S.docs[path], 2, /^days\//.test(path) || (/^workouts\//.test(path) && 'wk')); if (path === 'settings/main') fixSettings(data, raw, S.docs[path]); VIEW[path] = raw; if (!same(data, raw)) MERGED.add(path); // só avisa o app se a junção mudou algo
      { const nt = noteTxt(); if (nt) setTimeout(() => { try { if (typeof toast === 'function') toast(nt, 9000); } catch (_) {} }, 0); } } // C2-11 (aviso na hora) e C2-09
    if (OUT[path] === undefined) { BASE[path] = S.docs[path] === undefined ? null : clone(S.docs[path]); BVER[path] = S.ver[path] || 0; saveBase(); }
    S.docs[path] = clone(data);
    OUT[path] = clone(data); persistOut(); saveCache();
  }
  function docRef(path) {
    return {
      async set(data) {
        BUSY[path] = (BUSY[path] || 0) + 1;
        try {
          stage(path, data);
          // Sem internet (ou antes da primeira leitura do servidor) a gravação fica na fila do aparelho e sai sozinha depois.
          await sync();
          if (OUT[path] !== undefined && !S.srvErr && !S.authErr) await sync(); // a sincronização em curso já tinha passado da etapa de envio
        } finally { BUSY[path]--; }
        if (MERGED.delete(path)) setTimeout(emit, 0); // o documento foi juntado com o do servidor: o app recebe a versão juntada assim que esta gravação termina
        paint();
      },
      async delete() { if (!canW()) return;
        delete S.docs[path]; delete BASE[path]; delete VIEW[path]; saveBase();
        OUT[path] = null; persistOut(); saveCache();
        await sync();
        if (OUT[path] !== undefined && !S.srvErr && !S.authErr) await sync();
        paint();
      },
      async get() { await sync(); const d = S.docs[path]; return { exists: d !== undefined, id: path.split('/').pop(), data: () => clone(d) }; },
      onSnapshot(cb) {
        const fn = () => { const d = S.docs[path]; cb({ exists: d !== undefined, id: path.split('/').pop(), data: () => clone(d) }); };
        S.listeners.add(fn);
        if (S.ready) setTimeout(fn, 0);
        return () => S.listeners.delete(fn);
      }
    };
  }

  const db = Object.freeze({
    collection: name => query(name),
    doc: path => docRef(path)
  });

  /* ---------------- IA ---------------- */
  const toB64 = async blob => {
    const buf = new Uint8Array(await blob.arrayBuffer()); let s = '';
    for (let i = 0; i < buf.length; i += 0x8000) s += String.fromCharCode.apply(null, buf.subarray(i, i + 0x8000));
    return btoa(s);
  };
  let AI_TIMEOUT = 180000; // 3 min por pedido à IA (um lote de até 4 páginas); o laboratório encurta por ncSync.aiTimeout
  async function ask(input, opts, json) {
    opts = opts || {};
    const messages = typeof input === 'string' ? [{ role: 'user', content: input }] : input;
    const images = await Promise.all((opts.images || []).map(async b => ({ type: b.type || 'image/jpeg', data: await toB64(b) })));
    let r, j, late = false;
    // QA 7 (P-06): limite de tempo, como nas rotas do banco. Pedido preso (ou resposta que para no meio) conta como "sem conexão" e o app tenta de novo.
    const ac = new AbortController(); const tm = setTimeout(() => { late = true; ac.abort(); }, AI_TIMEOUT);
    if (opts.signal) { if (opts.signal.aborted) ac.abort(); else opts.signal.addEventListener('abort', () => ac.abort(), { once: true }); }
    try {
      try {
        r = await fetch(API + '/ai', { method: 'POST', headers: { 'Content-Type': 'application/json' }, credentials: 'same-origin', redirect: 'manual', signal: ac.signal,
          body: JSON.stringify({ messages, images, tier: opts.modelTier || 'default', json }) });
      } catch (e) { if (e.name === 'AbortError' && !late) throw err('aborted', 'Cancelado'); throw err('offline', 'Sem conexão com o servidor'); }
      if (r.type === 'opaqueredirect' || r.status === 401 || (r.status >= 300 && r.status < 400)) { S.authErr = true; paint(); throw err('session_expired', SESSION_MSG); }
      j = await r.json().catch(() => null);
      if (!j && late) throw err('offline', 'Sem conexão com o servidor');
    } finally { clearTimeout(tm); }
    if (!r.ok || !j) throw err((j && j.code) || 'ai_error', (j && j.message) || ('Erro ' + r.status));
    if (opts.onText) try { opts.onText({ text: j.text, delta: j.text }); } catch (e) {}
    return j;
  }
  function parseJSON(t) {
    const s = String(t || '').trim().replace(/^```(?:json)?\s*/i, '').replace(/```\s*$/, '');
    try { return JSON.parse(s); } catch (e) {}
    const a = s.search(/[\[{]/), b = Math.max(s.lastIndexOf('}'), s.lastIndexOf(']'));
    if (a >= 0 && b > a) { try { return JSON.parse(s.slice(a, b + 1)); } catch (e) {} }
    throw Object.assign(err('invalid_json', 'A resposta veio fora do formato esperado.'), { text: t });
  }
  const sample = async (input, opts) => { const j = await ask(input, opts, false); return { text: j.text, truncated: j.truncated }; };
  sample.json = async (input, opts) => parseJSON((await ask(input, opts, true)).text);
  sample.limits = async () => ({ maxPromptBytes: 262144, images: { maxCount: 20, maxInputBytes: 3.5 * 1024 * 1024, mediaTypes: ['image/jpeg', 'image/png', 'image/webp', 'image/gif'] } });

  /* ---------------- arquivos ---------------- */
  const assets = {
    async upload(blob) {
      if (blob.size > 20 * 1024 * 1024) throw err('too_large', 'O limite é 20 MB por arquivo');
      // QA 8 (C2-06): arquivo sem tipo (app Arquivos, AirDrop) ganha o tipo pela extensão; senão o /api/assets recusa
      const nm = String(blob.name || '').toLowerCase();
      const ty = blob.type || (/\.mov$/.test(nm) ? 'video/quicktime' : /\.(mp4|m4v)$/.test(nm) ? 'video/mp4' : /\.webm$/.test(nm) ? 'video/webm' : /\.(jpe?g)$/.test(nm) ? 'image/jpeg' : /\.png$/.test(nm) ? 'image/png' : /\.(heic|heif)$/.test(nm) ? 'image/heic' : 'application/octet-stream');
      return call('POST', '/assets', blob, { 'Content-Type': ty });
    },
    async delete(id) { await call('DELETE', '/assets?id=' + encodeURIComponent(id)); },
    async list() { return { assets: [], usage: {} }; }
  };

  /* ---------------- usuário ---------------- */
  const user = { id: async () => 'owner', me: async () => ({ id: 'owner', name: '' }), isOwner: () => true, canEdit: () => true, can: () => true, profiles: async () => ({}) };

  /* ---------------- entrada ---------------- */
  let online = null;
  /* fase n (decisão 4): espelho (aba só de leitura) = a cópia do aparelho com a fila por cima, como a aba que grava a vê */
  let MC = null, MO = null;
  function mirror() {
    let c = '', o = ''; try { c = localStorage.getItem(CACHE_KEY) || ''; o = localStorage.getItem(OUTBOX_KEY) || ''; } catch (e) { return false; }
    if (c === MC && o === MO && S.ready) return false; MC = c; MO = o;
    try { const cc = JSON.parse(c || 'null'), ob = JSON.parse(o || '{}'); const docs = (cc && isObj(cc.docs)) ? cc.docs : {};
      if (isObj(ob)) Object.keys(ob).forEach(p => { if (ob[p] === null) delete docs[p]; else docs[p] = ob[p]; });
      S.docs = docs; S.ver = (cc && isObj(cc.ver)) ? cc.ver : {}; S.since = (cc && cc.since) || 0; } catch (e) { return false; }
    S.ready = true; S.stale = false; S.srvErr = ''; emit(); return true;
  }
  /* perdeu a vez: o que está na memória desta aba sai (a fila, a base e o vetor ficam no aparelho, para a aba que grava) */
  function dropAll() { clearTimeout(saveT); OUT = {}; BASE = {}; BVER = {}; [LASTP, ANC, VIEW, CONFL].forEach(o => Object.keys(o).forEach(k => { delete o[k]; })); MERGED.clear(); GONE.clear(); MC = MO = null; booted = false; }
  /* assumiu: lê de novo do aparelho a cópia, a fila (com a de quem gravava antes), a base e o vetor, como ao abrir, e envia */
  function reloadAll() {
    dropAll(); S.docs = {}; S.ver = {}; S.since = 0;
    try { const c = JSON.parse(localStorage.getItem(CACHE_KEY) || 'null'); if (c && c.docs) { S.docs = c.docs; S.since = c.since || 0; S.ver = c.ver || {}; } } catch (e) {}
    try { const o = JSON.parse(localStorage.getItem(OUTBOX_KEY) || '{}'); if (o && typeof o === 'object') OUT = o; } catch (e) {}
    Object.entries(OUT).forEach(([p, v]) => { if (v === null) delete S.docs[p]; else S.docs[p] = clone(v); });
    Object.keys(OUT).forEach(p => { LASTP[p] = JSON.stringify(OUT[p]); });
    try { const b = JSON.parse(localStorage.getItem(BASE_KEY) || '{}'); if (b && typeof b === 'object') BASE = b; } catch (e) {}
    Object.keys(BASE).forEach(p => { if (!(p in OUT)) delete BASE[p]; });
    try { const o = JSON.parse(localStorage.getItem(BVER_KEY) || '{}'); if (o && typeof o === 'object') BVER = o; } catch (e) {}
    const sid = SV.sid, n = SV.n || 0; try { const o = JSON.parse(localStorage.getItem(SV_KEY) || 'null'); if (o && typeof o === 'object') SV = Object.assign({ sid: '', n: 0, vv: {}, sent: {}, ack: {} }, o); } catch (e) {}
    SV.sid = sid; SV.n = Math.max(n, SV.n || 0); SV.vv = isObj(SV.vv) ? SV.vv : {}; SV.sent = isObj(SV.sent) ? SV.sent : {}; SV.ack = isObj(SV.ack) ? SV.ack : {};
    Object.keys(SV.sent).forEach(k => { if (!SV.sent[k] || !SV.sent[k].s) delete SV.sent[k]; }); Object.keys(SV.ack).forEach(k => { if (!SV.ack[k] || !SV.ack[k].s) delete SV.ack[k]; });
    /* envio em voo da aba que gravava antes (fs): fica guardado à parte, para o envio desta aba no mesmo registro não apagar a prova de que ele chegou */
    /* (envio que o servidor já mostrou ter chegado, na última leitura guardada, não vale mais como prova: a base andou depois dele) */
    SV.fs = isObj(SV.fs) ? SV.fs : {}; Object.keys(SV.sent).forEach(k => { const x = SV.sent[k]; if (x && x.s !== SV.sid) { if (((SV.vv[k] || {})[x.s] || 0) < x.n) SV.fs[k] = x; delete SV.sent[k]; } });
    Object.keys(SV.fs).forEach(k => { const x = SV.fs[k]; if (!x || ((SV.vv[k] || {})[x.s] || 0) >= x.n) delete SV.fs[k]; });
  }
  let booted = false, roleSub = false;
  /* o que a abertura grava no aparelho (fila juntada com a cópia, dono da fila, base, vetor) só é gravado pela aba que grava */
  function boot() { if (booted || !canW()) return; booted = true; try { openMerge(); } catch (e) { console.warn('fila ao abrir', e); } saveSV(); }
  NCS.role = w => { try { if (w) { reloadAll(); boot(); Object.keys(BUSY).forEach(p => { if (BUSY[p] > 0) { MERGED.add(p); if (p in APPV && !same(APPV[p], S.docs[p])) VIEW[p] = clone(APPV[p]); } }); emit(); if (started) sync(); } /* gravação do app em curso: recebe a versão do aparelho assim que terminar */ else { dropAll(); mirror(); } paint(); } catch (e) { console.warn('aba', e); } };
  function check() {
    if (!roleSub && window.NC_ABA && typeof window.NC_ABA.on === 'function') { roleSub = true; window.NC_ABA.on(NCS.role); }
    boot();
    if (!online) online = (async () => {
      try { const pj = await call('GET', '/ping'); if (pj && pj.ver) NCS.fnVer = String(pj.ver); }
      catch (e) {
        // Site sem as rotas /api (cópia estática) e nada guardado deste site no aparelho: o app segue no modo local.
        if (e.code === 'http_404' && !Object.keys(S.docs).length && !queued()) {
          console.warn('Cloudflare indisponível', e);
          NCS.localMsg = 'Modo local: este endereço não tem o banco do site. Os dados ficam só neste navegador.';
          return false;
        }
        // Qualquer outra falha (sem rede, erro do servidor, sessão vencida): continua no banco do site.
        // Com cópia no aparelho, abre a cópia avisando; sem cópia, espera o servidor. Nunca cai no modo local por erro.
        S.srvErr = e.code || 'erro';
      }
      schedule(); sync(); return true;
    })();
    return online;
  }
  // Mensagens do app que falam do Claude passam a falar deste site
  window.addEventListener('DOMContentLoaded', () => {
    try {
      AI_COPY.sampling_disabled = 'A IA ainda não está ligada neste site: falta cadastrar a chave da Anthropic no Cloudflare.';
      AI_COPY.not_granted = SESSION_MSG;
      AI_COPY.session_expired = SESSION_MSG;
      AI_COPY.offline = 'Sem conexão: a leitura por IA precisa de internet. Tente de novo quando a rede voltar.';
    } catch (e) {}
  });

  /* C2-01 (duas abas), ao abrir: a alteração guardada na fila é juntada com a versão do servidor que o cache tem e que a base dela não tinha */
  function openMerge() { /* fase n: chamado por boot() */
  { const an = lsGet(ANC_KEY); Object.keys(OUT).forEach(p => { if (Array.isArray(an[p])) an[p].forEach(x => { if (x && x.j) ancAdd(p, x.j, x.bv, x.t); }); if (LASTP[p]) ancAdd(p, LASTP[p]); }); } // versões da alteração guardada (de quem a deixou)
  try { const c = JSON.parse(localStorage.getItem(CACHE_KEY) || 'null'); const cv = (c && isObj(c.ver)) ? c.ver : {}, cd = (c && isObj(c.docs)) ? c.docs : {}; let mx = false;
    Object.keys(OUT).forEach(p => { if (OUT[p] === null || typeof BVER[p] !== 'number') return; // fila de antes desta versão: fica como era
      if ((cv[p] || 0) > BVER[p] && cd[p] != null) { const sd = cd[p]; if (!same(sd, BASE[p])) { const m = merge3(BASE[p], OUT[p], sd, 2, /^days\//.test(p) || (/^workouts\//.test(p) && 'wk')); if (p === 'settings/main') fixSettings(m, OUT[p], sd); OUT[p] = m; S.docs[p] = clone(m); noteTxt(); mx = true; } BASE[p] = clone(sd); BVER[p] = cv[p]; }
      S.ver[p] = Math.max(S.ver[p] || 0, BVER[p]); });
    if (mx) persistOut(); else setOwn(lsGet(OUTBOX_KEY)); saveBase(); } catch (e) { console.warn('fila ao abrir', e); } // esta aba assume a fila que carregou
  }
  const NS = { db, sample, assets, user };
  window.claude = Object.freeze({ use: async name => (NS[name] && await check()) ? NS[name] : null });
})();
