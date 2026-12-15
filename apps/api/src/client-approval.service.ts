import { BadRequestException, ConflictException, ForbiddenException, GoneException, Injectable, NotFoundException } from '@nestjs/common';
import { randomBytes, createHash } from 'node:crypto';
import { ClientApproval, Prisma, User } from '@terzo/database';
import { PrismaService } from './prisma.service';
import { AccessService } from './access.service';
import { StorageService } from './storage.service';
import { EventsService } from './events.service';

type ApprovalKind = 'calendar' | 'creative';
type FileItem = { assetId?: string; url?: string; name: string; mime?: string };
type PostItem = { id: string; date: string; title: string; caption: string; format: string; notes: string; kind: string; creativeId?: string; movedFrom?: string };
type ApprovalSnapshot = {
  clientName: string;
  production?: boolean;
  version?: number;
  responses?: Array<{id:string;decision:string;adjustmentType:string;comment:string;name:string;at:string}>;
  kind: ApprovalKind;
  title: string;
  month?: string;
  posts?: PostItem[];
  files: FileItem[];
  creativeVersions?: Array<{ id: string; updatedAt: string }>;
};

const TOKEN_PATTERN = /^[a-f0-9]{64}$/;
const ID_PATTERN = /^(?!\.\.?$)[a-zA-Z0-9_.~:@+-]{1,200}$/;
const safeText = (value: unknown, limit = 400) => typeof value === 'string' ? value.trim().slice(0, limit) : '';
const safeHttpsUrl = (input: unknown) => {
  const url = safeText(input, 2000);
  if (!url) return '';
  try {
    const parsed = new URL(url);
    return parsed.protocol === 'https:' && !parsed.username && !parsed.password ? url : '';
  } catch {
    return '';
  }
};
const hash = (token: string) => createHash('sha256').update(token).digest('hex');

/**
 * Uma aprovação é um snapshot imutável de UMA versão de UM conteúdo.
 * Não usa sessão do Terzo para o cliente; um token aleatório, com prazo,
 * revogação e uso único identifica somente o material explicitamente enviado.
 */
@Injectable()
export class ClientApprovalService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly access: AccessService,
    readonly storage: StorageService,
    private readonly events?: EventsService,
  ) {}

  private assertKind(kind: string): asserts kind is ApprovalKind {
    if (kind !== 'calendar' && kind !== 'creative') throw new BadRequestException('invalid_kind');
  }

  private allowed(user: User, data: Record<string, unknown>): boolean {
    if (this.access.level(user) >= 3) return true;
    if (!user.memberId) return false;
    return data.copyId === user.memberId || data.artId === user.memberId ||
      data.memberId === user.memberId;
  }

  private async target(user: User, kind: string, targetId: string) {
    this.assertKind(kind);
    if (!ID_PATTERN.test(targetId)) throw new BadRequestException('invalid_target');
    const collection = kind === 'calendar' ? 'calendars' : 'creatives';
    const target = await this.prisma.document.findUnique({
      where: { collection_id: { collection, id: targetId } },
    });
    if (!target) throw new NotFoundException('target_not_found');
    const data = target.data as Record<string, unknown>;
    const clientId = safeText(data.clientId, 200);
    let permitted = this.allowed(user, data);
    if (!permitted && kind === 'calendar' && data.productionVersion === 2 && user.memberId) {
      const member = await this.prisma.document.findUnique({where:{collection_id:{collection:'members',id:user.memberId}}});
      const actor = member?.data as Record<string,unknown> | undefined;
      permitted = !!actor && !actor.disabled && actor.accountId === user.id && (actor.leader === true || actor.admin === true);
    }
    if (!ID_PATTERN.test(clientId) || !this.access.can(user, collection + '/' + targetId, 'read') || !permitted) {
      throw new ForbiddenException('permission_denied');
    }
    const client = await this.prisma.document.findUnique({
      where: { collection_id: { collection: 'clients', id: clientId } },
    });
    if (!client) throw new NotFoundException('client_not_found');
    const clientName = safeText((client.data as Record<string, unknown>).name, 120) || 'Cliente';
    return { target, data, clientId, clientName };
  }

  private fileItems(kind: ApprovalKind, data: Record<string, unknown>): FileItem[] {
    if (kind === 'creative') {
      const assetId = safeText(data.assetId, 64);
      const url = safeHttpsUrl(data.link);
      return [
        ...( /^[a-f0-9]{32}$/.test(assetId) ? [{ assetId, name: safeText(data.fileName || data.title, 160) || 'Arte' }] : []),
        ...(url ? [{ url, name: safeText(data.title, 160) || 'Abrir arte' }] : []),
      ];
    }

    if (data.productionVersion === 2 && Array.isArray(data.posts)) {
      return data.posts.flatMap((post: any) => Array.isArray(post?.files) ? post.files : []).flatMap((file: any): FileItem[] => {
        const assetId = safeText(file?.assetId, 64);
        return /^[a-f0-9]{32}$/.test(assetId) ? [{ assetId, name: safeText(file.name, 160) || 'Arquivo' }] : [];
      });
    }
    const subs = Array.isArray(data.subs) ? data.subs as Array<Record<string, unknown>> : [];
    // Prioriza o material aprovado na validação final; não expõe rascunhos internos.
    const approved = subs.filter((s) => s.stage === 'validacao' && s.status === 'approved').at(-1);
    const selected = approved && Array.isArray(approved.files) ? approved.files : [];
    return selected.slice(0, 30).flatMap((raw): FileItem[] => {
      if (!raw || typeof raw !== 'object') return [];
      const file = raw as Record<string, unknown>;
      const assetId = safeText(file.assetId, 64);
      if (/^[a-f0-9]{32}$/.test(assetId))
        return [{ assetId, name: safeText(file.name, 160) || 'Arquivo' }];
      const url = safeHttpsUrl(file.link);
      return url ? [{ url, name: safeText(file.name, 160) || 'Arquivo externo' }] : [];
    });
  }

  private posts(data: Record<string, unknown>, month: string): PostItem[] {
    if (!Array.isArray(data.posts)) return [];
    return data.posts.slice(0, data.productionVersion === 2 ? 200 : 100).flatMap((raw) => {
      if (!raw || typeof raw !== 'object') return [];
      const item = raw as Record<string, unknown>;
      const date = safeText(item.date, 10);
      if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || date.slice(0, 7) !== month) return [];
      return [{
        id: safeText(item.id, 200),
        date,
        title: safeText(item.title, 200),
        caption: safeText(item.caption, 3000),
        format: safeText(item.format, 100),
        notes: safeText(item.notes, 1000),
        kind: item.kind === 'special' ? 'special' : 'regular',
        ...(data.productionVersion === 2 ? {
          time: safeText(item.time, 5), head: safeText(item.head, 2000), subhead: safeText(item.subhead, 2000),
          cta: safeText(item.cta, 10000), hashtags: safeText(item.hashtags, 10000), slides: safeText(item.slides, 10000),
          assetIds: Array.isArray(item.files) ? item.files.map((f: any) => safeText(f?.assetId, 64)).filter(id => /^[a-f0-9]{32}$/.test(id)) : [],
        } : {}),
        ...(ID_PATTERN.test(safeText(item.creativeId, 200)) ? { creativeId: safeText(item.creativeId, 200) } : {}),
        ...(item.movedFrom ? { movedFrom: safeText(item.movedFrom, 10) } : {}),
      }];
    }).sort((a, b) => a.date.localeCompare(b.date));
  }

  private async snapshot(kind: ApprovalKind, data: Record<string, unknown>, clientId: string, clientName: string): Promise<ApprovalSnapshot> {
    const month = safeText(data.month, 7);
    const title = kind === 'calendar'
      ? 'Calendário de ' + month
      : safeText(data.title, 180) || 'Arte avulsa';
    const posts = kind === 'calendar' ? this.posts(data, month) : undefined;
    const linked = [...new Set((posts || []).map((post) => post.creativeId).filter((id): id is string => !!id))];
    const creativeDocs = linked.length ? await this.prisma.document.findMany({
      where: { collection: 'creatives', id: { in: linked } },
      select: { id: true, data: true, updatedAt: true },
    }) : [];
    // A prévia do cliente só contém peças liberadas internamente e do mesmo cliente.
    const approvedCreatives = creativeDocs.filter((doc) => {
      const creative = doc.data as Record<string, unknown>;
      return creative.clientId === clientId && ['Liberado para o cliente', 'Aprovado', 'Publicado'].includes(String(creative.status || ''));
    });
    const creativeVersions = approvedCreatives.map((doc) => ({ id: doc.id, updatedAt: String(doc.updatedAt) }));
    const rawFiles = [
      ...this.fileItems(kind, data),
      ...approvedCreatives.flatMap((doc) => this.fileItems('creative', doc.data as Record<string, unknown>)),
    ];
    const ids = [...new Set(rawFiles.map((file) => file.assetId).filter((id): id is string => !!id))];
    const assets = ids.length ? await this.prisma.asset.findMany({
      where: { id: { in: ids }, clientId },
      select: { id: true, mime: true, name: true },
    }) : [];
    const seenFiles = new Set<string>();
    const files = rawFiles.flatMap((file) => {
      if (file.url) return [file];
      const asset = assets.find((a) => a.id === file.assetId);
      return asset ? [{ assetId: asset.id, name: file.name || asset.name || 'Arquivo', mime: asset.mime }] : [];
    }).filter((file) => {
      const key = file.assetId || file.url || '';
      if (!key || seenFiles.has(key)) return false;
      seenFiles.add(key);
      return true;
    });
    if (kind === 'calendar' && !/^\d{4}-(0[1-9]|1[0-2])$/.test(month))
      throw new BadRequestException('invalid_calendar_month');
    if (data.productionVersion === 2) {
      const verified = new Set(files.map(f=>f.assetId));
      if (!posts?.length || posts.length !== (data.posts as unknown[]).length || posts.some(p=>{
        const ids = (p as PostItem & {assetIds?:string[]}).assetIds || [];
        return !ids.length || ids.some(id=>!verified.has(id)) || !p.caption;
      })) throw new BadRequestException('calendar_has_invalid_or_missing_assets');
    }
    if (!files.length && !posts?.length) throw new BadRequestException('empty_approval');
    if (kind === 'calendar' && !files.length && !posts?.some((post) => post.title || post.caption))
      throw new BadRequestException('calendar_needs_content');
    if (kind === 'creative' && !files.length) throw new BadRequestException('creative_needs_file');
    return { clientName, kind, title, ...(data.productionVersion === 2 ? {production:true,version:1} : {}), ...(kind === 'calendar' ? { month, posts, creativeVersions } : {}), files };
  }

  async create(user: User, input: { kind?: string; targetId?: string }) {
    const kind = safeText(input?.kind);
    const targetId = safeText(input?.targetId, 200);
    const { target, data, clientId, clientName } = await this.target(user, kind, targetId);
    const production = kind === 'calendar' && data.productionVersion === 2;
    if (production) {
      const member = user.memberId ? await this.prisma.document.findUnique({where:{collection_id:{collection:'members',id:user.memberId}}}) : null;
      const actor = member?.data as Record<string,any> | undefined;
      if (this.access.level(user)<3 && (!actor || actor.disabled || actor.accountId!==user.id || !(actor.leader===true || actor.admin===true)))
        throw new ForbiddenException('only_leadership_can_review_copy');
      if (data.stage !== 'revisao_interna') throw new BadRequestException('copy_not_in_review');
    }
    const snap = await this.snapshot(kind as ApprovalKind, data, clientId, clientName);
    const token = randomBytes(32).toString('hex');
    let reused = false;
    let approvalId: string;
    const now = BigInt(Date.now());
    const recordId = randomBytes(16).toString('hex');
    approvalId = recordId;
    let updatedCalendar: Record<string,unknown> | undefined;
    await this.prisma.$transaction(async (db) => {
      if (production) {
        await db.$queryRaw`SELECT pg_advisory_xact_lock(hashtext(${targetId}))`;
        const fresh = await db.document.findUnique({where:{collection_id:{collection:'calendars',id:targetId}}});
        const c = fresh?.data as Record<string,any> | undefined;
        if (!fresh || fresh.updatedAt !== target.updatedAt || c?.stage !== 'revisao_interna') throw new ConflictException('copy_changed_review_again');
        const previous = await db.clientApproval.findFirst({where:{kind,targetId,revokedAt:null},orderBy:{createdAt:'desc'}});
        if (previous && (previous.snapshot as unknown as ApprovalSnapshot).production) {
          const old = previous.snapshot as unknown as ApprovalSnapshot;
          snap.version = (old.version || 1) + 1;
          snap.responses = (old.responses || []).filter(r=>r.decision==='approved' && snap.posts?.some(p=>p.id===r.id));
          reused = true;
          approvalId = previous.id;
          await db.clientApproval.update({where:{id:previous.id},data:{snapshot:snap as unknown as Prisma.InputJsonValue,status:'pending',decidedAt:null,decidedBy:null,comment:null,sourceUpdatedAt:now,expiresAt:now+14n*86_400_000n}});
        }
        const stamp = new Date().toISOString();
        updatedCalendar = {...c,stage:'com_cliente',copyReviewedAt:stamp,copyReviewedBy:user.id,history:[...(c.history||[]),{k:'etapa',to:'com_cliente',at:stamp,by:user.id}]};
        await db.document.update({where:{collection_id:{collection:'calendars',id:targetId}},data:{data:updatedCalendar as Prisma.InputJsonValue,updatedAt:now,updatedBy:user.id}});
      }
      if (reused) return;
      // Nova versão cancela somente convites pendentes do mesmo conteúdo.
      await db.clientApproval.updateMany({
        where: { kind, targetId, status: 'pending', revokedAt: null },
        data: { revokedAt: now },
      });
      await db.clientApproval.create({
        data: {
          id: recordId, tokenHash: hash(token), kind, targetId, clientId,
          title: snap.title, snapshot: snap as unknown as Prisma.InputJsonValue,
          status: 'pending', requestedBy: user.id,
          sourceUpdatedAt: production ? now : target.updatedAt, createdAt: now,
          expiresAt: now + 14n * 86_400_000n,
        },
      });
    });
    if (updatedCalendar) this.events?.broadcast('calendars',targetId,updatedCalendar);
    return { id: approvalId, token: reused ? null : token, reused, expiresAt: Number(now + 14n * 86_400_000n) };
  }

  async list(user: User, kind: string, targetId: string) {
    await this.target(user, kind, targetId);
    const items = await this.prisma.clientApproval.findMany({
      where: { kind, targetId }, orderBy: { createdAt: 'desc' }, take: 30,
    });
    return {
      items: items.map((row) => ({
        id: row.id, kind: row.kind, status: row.revokedAt ? 'revoked' : row.status,
        requestedBy: row.requestedBy, createdAt: Number(row.createdAt),
        expiresAt: Number(row.expiresAt), decidedAt: row.decidedAt ? Number(row.decidedAt) : null,
        decidedBy: row.decidedBy, comment: row.comment,
      })),
    };
  }

  async overview(user: User) {
    const rows = await this.prisma.clientApproval.findMany({
      where: this.access.level(user) >= 3 ? {} : { requestedBy: user.id },
      orderBy: { createdAt: 'desc' },
      take: 200,
      select: {
        id: true, kind: true, targetId: true, clientId: true, title: true,
        status: true, revokedAt: true, requestedBy: true, createdAt: true,
        expiresAt: true, decidedBy: true, decidedAt: true, comment: true,
      },
    });
    return {
      items: rows.map((row) => ({
        id: row.id, kind: row.kind, targetId: row.targetId, clientId: row.clientId,
        title: row.title, status: row.revokedAt ? 'revoked' : row.status,
        requestedBy: row.requestedBy, createdAt: Number(row.createdAt),
        expiresAt: Number(row.expiresAt), decidedAt: row.decidedAt ? Number(row.decidedAt) : null,
        decidedBy: row.decidedBy, comment: row.comment,
      })),
    };
  }

  async revoke(user: User, id: string) {
    const row = await this.prisma.clientApproval.findUnique({ where: { id } });
    if (!row) throw new NotFoundException('approval_not_found');
    await this.target(user, row.kind, row.targetId);
    await this.prisma.clientApproval.updateMany({
      where: { id, revokedAt: null, status: 'pending' },
      data: { revokedAt: BigInt(Date.now()) },
    });
    return { ok: true };
  }

  private async getRecord(token: string): Promise<ClientApproval> {
    if (!TOKEN_PATTERN.test(token)) throw new NotFoundException('link_not_found');
    const row = await this.prisma.clientApproval.findUnique({ where: { tokenHash: hash(token) } });
    if (!row) throw new NotFoundException('link_not_found');
    if (row.revokedAt || row.expiresAt <= BigInt(Date.now())) throw new GoneException('link_expired_or_revoked');
    return row;
  }

  private async assertCurrent(row: ClientApproval) {
    const collection = row.kind === 'calendar' ? 'calendars' : 'creatives';
    const source = await this.prisma.document.findUnique({
      where: { collection_id: { collection, id: row.targetId } },
      select: { updatedAt: true },
    });
    if ((row.snapshot as unknown as ApprovalSnapshot).production) {
      if (!source) throw new NotFoundException('target_not_found');
      return; // Snapshot publicado permanece isolado dos rascunhos internos.
    }
    if (!source || source.updatedAt !== row.sourceUpdatedAt)
      throw new ConflictException('material_updated_request_new_link');
    const snapshot = row.snapshot as unknown as ApprovalSnapshot;
    if (snapshot.creativeVersions?.length) {
      const linked = await this.prisma.document.findMany({
        where: { collection: 'creatives', id: { in: snapshot.creativeVersions.map((ref) => ref.id) } },
        select: { id: true, updatedAt: true },
      });
      if (snapshot.creativeVersions.some((ref) => {
        const doc = linked.find((item) => item.id === ref.id);
        return !doc || String(doc.updatedAt) !== ref.updatedAt;
      })) throw new ConflictException('linked_art_updated_request_new_link');
    }
  }

  async publicView(token: string) {
    const row = await this.getRecord(token);
    await this.assertCurrent(row);
    return {
      id: row.id, status: row.status, title: row.title, snapshot: row.snapshot as unknown as ApprovalSnapshot,
      createdAt: Number(row.createdAt), expiresAt: Number(row.expiresAt),
      decidedAt: row.decidedAt ? Number(row.decidedAt) : null,
      decidedBy: row.decidedBy || '', comment: row.comment || '',
    };
  }

  async decide(token: string, input: { decision?: string; name?: string; comment?: string; version?: number; responses?: unknown[] }) {
    const row = await this.getRecord(token);
    await this.assertCurrent(row);
    if ((row.snapshot as unknown as ApprovalSnapshot).production) return this.decideProduction(row,input);
    if (row.status !== 'pending') throw new ConflictException('already_decided');
    const decision = safeText(input?.decision, 20);
    if (!['approved', 'changes'].includes(decision)) throw new BadRequestException('invalid_decision');
    const name = safeText(input?.name, 120);
    const comment = safeText(input?.comment, 2000);
    if (name.length < 2) throw new BadRequestException('name_required');
    if (decision === 'changes' && comment.length < 3) throw new BadRequestException('comment_required');
    const time = BigInt(Date.now());
    const changed = await this.prisma.clientApproval.updateMany({
      where: { id: row.id, status: 'pending', revokedAt: null, expiresAt: { gt: time } },
      data: { status: decision, decidedBy: name, decidedAt: time, comment: comment || null },
    });
    if (!changed.count) throw new ConflictException('already_decided');
    await this.prisma.audit.create({
      data: { at: time, actor: 'client:' + name.slice(0, 80), action: 'client_approval_' + decision,
        target: row.kind + ':' + row.targetId, details: { approvalId: row.id, clientId: row.clientId } },
    }).catch(() => undefined); // Decisão já confirmada: falha no log não deve causar reenvio.
    return { ok: true, status: decision };
  }


  private async decideProduction(row: ClientApproval, input: {name?:string;version?:number;responses?:unknown[]}) {
    const name = safeText(input.name,120);
    if (name.length<2) throw new BadRequestException('name_required');
    const stamp = new Date().toISOString(), time = BigInt(Date.now());
    const result = await this.prisma.$transaction(async db => {
      await db.$queryRaw`SELECT pg_advisory_xact_lock(hashtext(${row.targetId}))`;
      const fresh = await db.clientApproval.findUnique({where:{id:row.id}});
      if (!fresh || fresh.revokedAt || fresh.expiresAt<=time || fresh.status!=='pending') throw new ConflictException('already_decided');
      const snapshot = fresh.snapshot as unknown as ApprovalSnapshot;
      if (input.version !== snapshot.version) throw new ConflictException('material_updated_request_new_link');
      const posts = snapshot.posts || [];
      if (!posts.length || !Array.isArray(input.responses) || input.responses.length!==posts.length) throw new BadRequestException('all_posts_require_response');
      const answers = new Map<string,any>();
      for (const raw of input.responses) {
        const r = raw as Record<string,unknown>;
        if (!r || !posts.some(p=>p.id===r.id) || answers.has(String(r.id))) throw new BadRequestException('invalid_post_response');
        const decision = safeText(r.decision,20), adjustmentType = safeText(r.adjustmentType,20), comment = safeText(r.comment,2000);
        if (!['approved','changes'].includes(decision) || (decision==='changes' && (!['text','art','both'].includes(adjustmentType)||comment.length<3))) throw new BadRequestException('invalid_post_response');
        answers.set(String(r.id),{id:String(r.id),decision,adjustmentType:decision==='changes'?adjustmentType:'',comment:decision==='changes'?comment:'',name,at:stamp});
      }
      for (const prior of snapshot.responses || []) {
        if (prior.decision==='approved') {
          if (answers.get(prior.id)?.decision!=='approved') throw new BadRequestException('previous_approval_is_locked');
          answers.set(prior.id,prior);
        }
      }
      const responses = [...answers.values()];
      const parent = await db.document.findUnique({where:{collection_id:{collection:'calendars',id:row.targetId}}});
      const c = parent?.data as Record<string,any> | undefined;
      if (!c || c.stage!=='com_cliente') throw new ConflictException('calendar_not_with_client');
      const approved = responses.every(r=>r.decision==='approved');
      const taskUpdates: Array<{id:string;data:Record<string,any>}> = [];
      const changes = responses.filter(r=>r.decision==='changes');
      const artChanges = changes.filter(r=>r.adjustmentType==='art'||r.adjustmentType==='both');
      const nextStage = approved?'pronto_programar':artChanges.length?'ajustes_cliente':'copy';
      for (const answer of artChanges) {
        const post = (c.posts||[]).find((p:any)=>p.id===answer.id);
        const taskId = String(post?.taskId||'');
        const taskRow = await db.document.findUnique({where:{collection_id:{collection:'todos',id:taskId}}});
        const task = taskRow?.data as Record<string,any>|undefined;
        if (!task || task.calendarId!==row.targetId || !['art','video'].includes(task.calendarPiece)) throw new BadRequestException('invalid_calendar_piece');
        const updated = {...task,status:'Em ajustes',doneAt:'',approvedAt:'',files:[],comments:[...(task.comments||[]),{text:answer.comment,at:stamp,by:'client:'+name,kind:'Ajustes do cliente'}],history:[...(task.history||[]),{s:'Em ajustes',at:stamp,by:'client:'+name,note:answer.comment}]};
        await db.document.update({where:{collection_id:{collection:'todos',id:taskId}},data:{data:updated as Prisma.InputJsonValue,updatedAt:time,updatedBy:'client:'+name}});
        taskUpdates.push({id:taskId,data:updated});
      }
      if (!approved && !artChanges.length) {
        const taskId = String(c.copyTaskId||'');
        const taskRow = await db.document.findUnique({where:{collection_id:{collection:'todos',id:taskId}}});
        const task = taskRow?.data as Record<string,any>|undefined;
        if (!task?.calendarCopy || task.calendarId!==row.targetId) throw new BadRequestException('invalid_copy_task');
        const updated = {...task,status:'Em ajustes',doneAt:'',comments:[...(task.comments||[]),...changes.map(r=>({text:r.comment,at:stamp,by:'client:'+name,kind:'Ajustes do cliente'}))],history:[...(task.history||[]),{s:'Em ajustes',at:stamp,by:'client:'+name}]};
        await db.document.update({where:{collection_id:{collection:'todos',id:taskId}},data:{data:updated as Prisma.InputJsonValue,updatedAt:time,updatedBy:'client:'+name}});
        taskUpdates.push({id:taskId,data:updated});
      }
      const programming = approved ? {
        status:'pronto_programar', createdAt:stamp, checkedPostIds:[],
        posts:(c.posts||[]).map((p:any)=>({id:p.id,taskId:p.taskId,date:p.date,time:p.time,format:p.format,head:p.head,caption:p.caption,files:p.files||[],cta:p.cta||'',hashtags:p.hashtags||'',subhead:p.subhead||'',slides:p.slides||''}))
      } : undefined;
      const calendar = {...c,...(programming?{programming}:{}),stage:nextStage,clientResponses:responses,clientRespondedAt:stamp,clientResponseHistory:[...(c.clientResponseHistory||[]),{version:snapshot.version,responses}],history:[...(c.history||[]),{k:'cliente',to:nextStage,at:stamp,by:name}]};
      await db.document.update({where:{collection_id:{collection:'calendars',id:row.targetId}},data:{data:calendar as Prisma.InputJsonValue,updatedAt:time,updatedBy:'client:'+name}});
      await db.clientApproval.update({where:{id:row.id},data:{status:approved?'approved':'changes',decidedBy:name,decidedAt:time,snapshot:{...snapshot,responses} as unknown as Prisma.InputJsonValue,sourceUpdatedAt:time}});
      return {calendar,status:approved?'approved':'changes',responses,taskUpdates};
    });
    this.events?.broadcast('calendars',row.targetId,result.calendar);
    for (const task of result.taskUpdates) this.events?.broadcast('todos',task.id,task.data);
    return {ok:true,status:result.status,responses:result.responses};
  }

  async publicAsset(token: string, assetId: string) {
    if (!/^[a-f0-9]{32}$/.test(assetId)) throw new NotFoundException('asset_not_found');
    const row = await this.getRecord(token);
    await this.assertCurrent(row);
    const snapshot = row.snapshot as unknown as ApprovalSnapshot;
    if (!snapshot.files?.some((f) => f.assetId === assetId)) throw new ForbiddenException('permission_denied');
    const asset = await this.prisma.asset.findUnique({ where: { id: assetId } });
    if (!asset || asset.clientId !== row.clientId) throw new NotFoundException('asset_not_found');
    return asset;
  }
}
