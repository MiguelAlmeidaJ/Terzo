'use client';

import { FormEvent, useEffect, useState } from 'react';
import { useParams } from 'next/navigation';
import './approval.css';

type Post = { id: string; date: string; title: string; caption: string; format: string; notes: string; kind: string; movedFrom?: string };
type PostAnswer = { id:string; decision:'approved'|'changes'; adjustmentType:string; comment:string; name?:string; at?:string };
type ProductionPost = Post & { time?:string; head?:string; subhead?:string; cta?:string; hashtags?:string; slides?:string; assetIds?:string[] };
type Attachment = { assetId?: string; url?: string; name: string; mime?: string };
type Approval = {
  id: string;
  title: string;
  status: 'pending' | 'approved' | 'changes';
  snapshot: { clientName: string; title: string; kind: 'calendar' | 'creative'; month?: string; production?:boolean; version?:number; responses?:PostAnswer[]; posts?: ProductionPost[]; files: Attachment[] };
  createdAt: number;
  expiresAt: number;
  decidedAt?: number;
  decidedBy?: string;
  comment?: string;
};

function friendlyError(code: string) {
  const map: Record<string, string> = {
    link_not_found: 'Este endereço de aprovação não existe.',
    link_expired_or_revoked: 'Este link expirou ou foi revogado. Solicite um novo link à agência.',
    material_updated_request_new_link: 'O material foi atualizado. Recarregue a página para conferir a versão atual.',
    already_decided: 'Esta validação já recebeu uma resposta.',
    name_required: 'Informe o seu nome para registrar a decisão.',
    comment_required: 'Descreva os ajustes necessários para a agência.',
  };
  return map[code] || 'Não foi possível concluir a solicitação. Tente novamente.';
}

function stamp(n: number | undefined) {
  return n ? new Date(n).toLocaleString('pt-BR', { dateStyle: 'medium', timeStyle: 'short' }) : '';
}


function ProductionReview({data,token,onDone}:{data:Approval;token:string;onDone:(result:Approval)=>void}) {
  const posts=data.snapshot.posts||[];
  const [view,setView]=useState<'feed'|'grid'>('feed');
  const [answers,setAnswers]=useState<Record<string,PostAnswer>>(()=>Object.fromEntries((data.snapshot.responses||[]).map(r=>[r.id,r])));
  const [slides,setSlides]=useState<Record<string,number>>({});
  const [name,setName]=useState(data.decidedBy||'');
  const [working,setWorking]=useState(false);
  const [error,setError]=useState('');
  const locked=data.status!=='pending';
  const preserved=new Set((data.snapshot.responses||[]).filter(r=>r.decision==='approved').map(r=>r.id));
  const complete=(p:ProductionPost)=>{const a=answers[p.id];return !!a&&(a.decision==='approved'||(!!a.adjustmentType&&a.comment.trim().length>=3))};
  const answered=posts.filter(complete).length;
  const update=(id:string,patch:Partial<PostAnswer>)=>{if(preserved.has(id))return;setAnswers(prev=>{const current:PostAnswer=prev[id]??{id,decision:'changes',adjustmentType:'',comment:''};return {...prev,[id]:{...current,...patch,id}};});};
  const files=(p:ProductionPost)=>(p.assetIds||[]).flatMap(id=>data.snapshot.files.filter(f=>f.assetId===id));
  const url=(f:Attachment)=>'/api/public-approvals/'+encodeURIComponent(token)+'/file/'+encodeURIComponent(f.assetId||'');
  const media=(f:Attachment|undefined,thumb=false)=>!f?<div className="production-placeholder">Sem prévia</div>:f.mime?.startsWith('image/')&&f.mime!=='image/svg+xml'?<img src={url(f)} alt={f.name} loading="lazy"/>:f.mime?.startsWith('video/')?<video src={url(f)} controls={!thumb} preload="metadata" playsInline/>:<a href={url(f)} target="_blank" rel="noreferrer">{f.name} ↗</a>;
  const status=(p:ProductionPost)=>!complete(p)?'Pendente':answers[p.id]?.decision==='approved'?'Aprovado':'Ajustes';
  async function send(e:FormEvent){
    e.preventDefault();if(locked||working||answered!==posts.length)return;
    setWorking(true);setError('');
    try{
      const res=await fetch('/api/public-approvals/'+encodeURIComponent(token)+'/decision',{method:'POST',cache:'no-store',headers:{'Content-Type':'application/json','X-Terzo':'1'},body:JSON.stringify({name:name.trim(),version:data.snapshot.version,responses:posts.map(p=>answers[p.id])})});
      const body=await res.json().catch(()=>({}));if(!res.ok)throw Error(friendlyError(body.error||body.message));
      onDone({...data,status:body.status,decidedBy:name.trim(),decidedAt:Date.now(),snapshot:{...data.snapshot,responses:body.responses}});
    }catch(e){setError(e instanceof Error?e.message:'Não foi possível enviar as respostas.')}finally{setWorking(false)}
  }
  return <section className="production-review">
    <header className="production-header"><small>PLANEJAMENTO DE CONTEÚDO · INSTAGRAM · VERSÃO {data.snapshot.version||1}</small><h1>{data.snapshot.clientName}</h1><p>{data.snapshot.month?new Date(data.snapshot.month+'-01T12:00:00Z').toLocaleDateString('pt-BR',{month:'long',year:'numeric',timeZone:'UTC'}):data.title}</p></header>
    <nav className="production-tabs" aria-label="Visualização"><button aria-pressed={view==='feed'} onClick={()=>setView('feed')}>Feed</button><button aria-pressed={view==='grid'} onClick={()=>setView('grid')}>Grade</button></nav>
    {view==='grid'?<div className="production-grid">{posts.map(p=><button className="production-tile" key={p.id} onClick={()=>{setView('feed');requestAnimationFrame(()=>requestAnimationFrame(()=>document.getElementById('post-'+p.id)?.scrollIntoView({block:'start',behavior:'smooth'})))}}>{media(files(p)[0],true)}<span>{status(p)}</span></button>)}</div>:<div className="production-feed">{posts.map((p,i)=>{const attachments=files(p),index=Math.min(slides[p.id]||0,Math.max(0,attachments.length-1)),a=answers[p.id];return <article id={'post-'+p.id} key={p.id} className="production-post">
      <header><strong>Publicação {i+1}</strong><span>{p.date.split('-').reverse().join('/')} {p.time} · {p.format}</span></header>
      <div className="production-media">{media(attachments[index])}{attachments.length>1&&<><button className="production-prev" aria-label="Imagem anterior" onClick={()=>setSlides(v=>({...v,[p.id]:(index+attachments.length-1)%attachments.length}))}>‹</button><button className="production-next" aria-label="Próxima imagem" onClick={()=>setSlides(v=>({...v,[p.id]:(index+1)%attachments.length}))}>›</button><span className="production-counter">{index+1}/{attachments.length}</span></>}</div>
      {attachments.length>1&&<div className="production-dots">{attachments.map((_,n)=><button key={n} aria-label={'Imagem '+(n+1)} aria-pressed={n===index} onClick={()=>setSlides(v=>({...v,[p.id]:n}))}/>)}</div>}
      <div className="production-copy">{p.head&&<h3>{p.head}</h3>}{p.subhead&&<strong>{p.subhead}</strong>}<p>{p.caption}</p>{p.cta&&<p>{p.cta}</p>}{p.hashtags&&<p>{p.hashtags}</p>}{p.slides&&<details><summary>Texto dos slides</summary><p>{p.slides}</p></details>}
      <span className="production-status">{status(p)}</span>{!locked&&!preserved.has(p.id)&&<div className="production-actions"><button aria-pressed={a?.decision==='approved'} onClick={()=>update(p.id,{decision:'approved',adjustmentType:'',comment:''})}>✓ Aprovar</button><button aria-pressed={a?.decision==='changes'} onClick={()=>update(p.id,{decision:'changes'})}>Pedir ajuste</button></div>}
      {a?.decision==='changes'&&<div className="external-form"><label>Tipo de ajuste<select disabled={locked} value={a.adjustmentType} onChange={e=>update(p.id,{adjustmentType:e.target.value})}><option value="">Selecione</option><option value="text">Texto</option><option value="art">Arte</option><option value="both">Texto e arte</option></select></label><label>Descreva a correção<textarea disabled={locked} maxLength={2000} value={a.comment} onChange={e=>update(p.id,{comment:e.target.value})}/></label></div>}</div>
    </article>})}</div>}
    <form className="production-bottom external-form" onSubmit={send}><strong>{answered} de {posts.length} publicações respondidas</strong><progress max={posts.length||1} value={answered}/>{locked?<p>Respostas enviadas. Obrigado!</p>:<><button type="button" onClick={()=>setAnswers(prev=>({...prev,...Object.fromEntries(posts.filter(p=>!prev[p.id]).map(p=>[p.id,{id:p.id,decision:'approved' as const,adjustmentType:'',comment:''}]))}))}>Aprovar os pendentes</button><label>Seu nome<input required minLength={2} maxLength={120} value={name} onChange={e=>setName(e.target.value)}/></label>{error&&<p role="alert">{error}</p>}<button className="external-submit" disabled={working||answered!==posts.length||name.trim().length<2}>{working?'Enviando…':'Enviar respostas'}</button></>}</form>
  </section>
}

export default function ExternalApprovalPage() {
  const params = useParams<{ token: string }>();
  const token = typeof params.token === 'string' ? params.token : '';
  const [data, setData] = useState<Approval | null>(null);
  const [loading, setLoading] = useState(true);
  const [working, setWorking] = useState(false);
  const [error, setError] = useState('');
  const [decision, setDecision] = useState<'approved' | 'changes' | null>(null);
  const [name, setName] = useState('');
  const [comment, setComment] = useState('');

  useEffect(() => {
    let live = true;
    if (!token) return;
    fetch('/api/public-approvals/' + encodeURIComponent(token), { cache: 'no-store' })
      .then(async (res) => {
        const body = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(friendlyError(body.error));
        return body as Approval;
      })
      .then((result) => { if (live) setData(result); })
      .catch((cause) => { if (live) setError(cause.message); })
      .finally(() => { if (live) setLoading(false); });
    return () => { live = false; };
  }, [token]);

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (!decision || !data || working) return;
    setWorking(true);
    setError('');
    try {
      const response = await fetch('/api/public-approvals/' + encodeURIComponent(token) + '/decision', {
        method: 'POST',
        cache: 'no-store',
        headers: { 'Content-Type': 'application/json', 'X-Terzo': '1' },
        body: JSON.stringify({ decision, name: name.trim(), comment: comment.trim() }),
      });
      const body = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(friendlyError(body.error));
      setData({ ...data, status: body.status, decidedBy: name.trim(), comment: comment.trim(), decidedAt: Date.now() });
      setDecision(null);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Erro ao registrar resposta.');
    } finally {
      setWorking(false);
    }
  }

  function fileElement(file: Attachment, index: number) {
    const url = file.assetId
      ? '/api/public-approvals/' + encodeURIComponent(token) + '/file/' + encodeURIComponent(file.assetId)
      : file.url;
    if (!url) return null;
    const media = file.mime || '';
    return (
      <div className="external-file" key={file.assetId || file.url || index}>
        {media.startsWith('image/') && media !== 'image/svg+xml' && <img src={url} alt={file.name} loading="lazy" />}
        {media.startsWith('video/') && <video src={url} controls preload="metadata" playsInline />}
        {media === 'application/pdf' && <iframe src={url} title={file.name} loading="lazy" />}
        <div className="external-file-bottom">
          <span>{file.name}</span>
          <a href={url} target="_blank" rel="noopener noreferrer">Abrir material <span aria-hidden>↗</span></a>
        </div>
      </div>
    );
  }

  return (
    <main className="external-approval">
      <div className="external-wrap">
        <header className="external-header">
          <div className="external-brand"><span className="external-brand-icon">T<span>.</span></span><span>TERZO<small>AGÊNCIA TERCEIRO ANDAR</small></span></div>
          <span className="external-header-note">Validação de conteúdo</span>
        </header>

        {loading ? <section className="external-box"><p>Carregando o material enviado…</p></section> :
          !data ? <section className="external-box external-error"><h1>Link indisponível</h1><p>{error}</p><small>Solicite à equipe um novo endereço de validação.</small></section> :
            data.snapshot.production ? <ProductionReview key={data.id+'-'+data.snapshot.version+'-'+data.status} data={data} token={token} onDone={setData}/> : <>
              <section className="external-hero">
                <div className="external-eyebrow">{data.snapshot.kind === 'calendar' ? 'CALENDÁRIO EDITORIAL' : 'ARTE AVULSA'}</div>
                <h1>{data.snapshot.title}</h1>
                <p>Olá, {data.snapshot.clientName}. Confira o material preparado pela Agência Terceiro Andar e registre sua aprovação ou os ajustes necessários.</p>
                <div className="external-meta"><span>Enviado em {stamp(data.createdAt)}</span><span>Link válido até {stamp(data.expiresAt)}</span></div>
              </section>

              {data.snapshot.posts?.length ? (
                <section className="external-box">
                  <div className="external-heading"><h2>Planejamento das publicações</h2><span>{data.snapshot.posts.length} publicações</span></div>
                  <div className="external-posts">
                    {data.snapshot.posts.map((post) => (
                      <article className="external-post" key={post.id}>
                        <div className="external-post-date"><strong>{post.date.slice(-2)}</strong><small>{new Date(post.date + 'T12:00:00Z').toLocaleDateString('pt-BR', { month: 'short', timeZone: 'UTC' }).replace('.', '')}</small></div>
                        <div className="external-post-info">
                          <div className="external-post-tags"><span>{post.kind === 'special' ? 'Data especial / campanha' : 'Publicação programada'}</span>{post.format && <span>{post.format}</span>}</div>
                          <h3>{post.title || 'Tema a definir'}</h3>
                          {post.caption && <p>{post.caption}</p>}
                          {post.notes && <p className="external-notes">{post.notes}</p>}
                          {post.movedFrom && <small className="external-moved">Realocada de {post.movedFrom.split('-').reverse().join('/')}</small>}
                        </div>
                        <time>{post.date.split('-').reverse().join('/')}</time>
                      </article>
                    ))}
                  </div>
                </section>
              ) : null}

              {data.snapshot.files.length > 0 && <section className="external-box">
                <div className="external-heading"><h2>{data.snapshot.kind === 'calendar' ? 'Artes e arquivos do calendário' : 'Material para aprovação'}</h2><span>{data.snapshot.files.length} arquivo(s)</span></div>
                <div className="external-files">{data.snapshot.files.map(fileElement)}</div>
              </section>}

              <section className="external-box external-decision">
                {data.status === 'pending' ? (
                  <>
                    <h2>Está tudo certo com o conteúdo?</h2>
                    <p>Seu retorno ficará registrado para que nossa equipe possa dar continuidade ao trabalho.</p>
                    <div className="external-actions">
                      <button className={decision === 'approved' ? 'selected' : ''} onClick={() => setDecision('approved')}>✓ Aprovar material</button>
                      <button className={decision === 'changes' ? 'selected changes' : 'changes'} onClick={() => setDecision('changes')}>↺ Solicitar ajustes</button>
                    </div>
                    {decision && <form className="external-form" onSubmit={submit}>
                      <label>Seu nome<input value={name} onChange={(e) => setName(e.target.value)} required minLength={2} maxLength={120} placeholder="Nome de quem está aprovando" /></label>
                      <label>{decision === 'changes' ? 'Quais ajustes precisamos fazer?' : 'Observações (opcional)'}
                        <textarea value={comment} onChange={(e) => setComment(e.target.value)} required={decision === 'changes'} minLength={decision === 'changes' ? 3 : undefined} maxLength={2000} rows={4} placeholder={decision === 'changes' ? 'Indique a data, a arte e o que precisa mudar…' : 'Alguma observação para a equipe?'} />
                      </label>
                      {error && <p className="external-inline-error" role="alert">{error}</p>}
                      <button className="external-submit" disabled={working} type="submit">{working ? 'Registrando…' : decision === 'approved' ? 'Confirmar aprovação' : 'Enviar solicitação de ajustes'}</button>
                    </form>}
                  </>
                ) : (
                  <div className="external-done" role="status">
                    <span className={data.status === 'approved' ? 'external-done-icon' : 'external-done-icon changes'}>{data.status === 'approved' ? '✓' : '↺'}</span>
                    <h2>{data.status === 'approved' ? 'Material aprovado!' : 'Ajustes solicitados'}</h2>
                    <p>Resposta registrada{data.decidedBy ? ' por ' + data.decidedBy : ''}{data.decidedAt ? ' em ' + stamp(data.decidedAt) : ''}.</p>
                    {data.comment && <blockquote>{data.comment}</blockquote>}
                    <small>Obrigado! A Agência Terceiro Andar recebeu sua resposta.</small>
                  </div>
                )}
              </section>
            </>
        }
        <footer className="external-footer">Terzo · Agência Terceiro Andar</footer>
      </div>
    </main>
  );
}
