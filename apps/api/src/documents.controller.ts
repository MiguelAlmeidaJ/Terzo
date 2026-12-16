import { BadRequestException, Body, Controller, Delete, Get, HttpCode, Post, Query, Req, Res, ForbiddenException } from '@nestjs/common';
import { Request, Response } from 'express';
import { createHash } from 'node:crypto';
import { Prisma } from '@terzo/database';
import { AccessService, segmentPattern } from './access.service';
import { AuthService } from './auth.service';
import { EventsService } from './events.service';
import { PrismaService } from './prisma.service';
import { now } from './config';

@Controller('api')
export class DocumentsController {
  constructor(private readonly prisma: PrismaService, private readonly auth: AuthService, private readonly access: AccessService, private readonly events: EventsService) {}

  @Get('db')
  async list(@Query('coll') collection: string, @Req() req: Request): Promise<{ docs: Array<{ id: string; data: unknown }> }> {
    const { user } = await this.auth.requireReady(req);
    if (!this.access.validCollection(collection)) throw new BadRequestException('invalid_path');
    const rows = await this.prisma.document.findMany({ where: { collection } });
    return { docs: rows.filter((row) => this.access.can(user, `${collection}/${row.id}`, 'read')).map((row) => ({ id: row.id, data: row.data })) };
  }

  @Post('db/set')
  @HttpCode(200)
  async set(@Body() body: any, @Req() req: Request) {
    const { user } = await this.auth.requireReady(req);
    if (!this.access.validCollection(body?.coll) || !segmentPattern.test(String(body?.id || '')) || !body?.data || typeof body.data !== 'object' || Array.isArray(body.data)) throw new BadRequestException('invalid_argument');
    if (!this.access.can(user, `${body.coll}/${body.id}`, 'write')) throw new ForbiddenException('permission_denied');
    if (JSON.stringify(body.data).length > 1024 * 1024) throw new BadRequestException('too_large');
    if (body.coll === 'calendars' && body.data.generatePieces === true)
      return this.createProductionCalendar(user, body.id, body.data);
    if (body.coll === 'todos') {
      const previous = await this.prisma.document.findUnique({ where: { collection_id: { collection: 'todos', id: body.id } } });
      const task = previous?.data as Record<string, any> | undefined;
      if (task && ['art', 'video'].includes(task.calendarPiece))
        return this.updateProductionPiece(user, body.id, body.data);
      if (task?.calendarCopy === true) return this.updateCalendarCopy(user, body.id, body.data);
      if (body.data.calendarPiece || body.data.calendarCopy) throw new ForbiddenException('calendar_piece_is_server_managed');
    }
    if (body.coll === 'calendars' && body.data.programmingAction)
      return this.updateCalendarProgramming(user, body.id, body.data);
    if (body.coll === 'calendars' && body.data.reviewAction === 'changes')
      return this.returnCalendarCopy(user, body.id, body.data);
    if (body.coll === 'calendars') {
      const current = await this.prisma.document.findUnique({ where: { collection_id: { collection: 'calendars', id: body.id } } });
      if ((current?.data as any)?.productionVersion === 2 || body.data.productionVersion === 2)
        throw new ForbiddenException('production_calendar_is_server_managed');
    }
    await this.validateSensitiveWrite(user, body.coll, body.id, body.data);
    await this.validatePortfolioWrite(user, body.coll, body.id, body.data);
    await this.validateTaskAndPublishing(user, body.coll, body.id, body.data);
    await this.validateNewAssetReferences(user, body.coll, body.id, body.data);
    await this.prisma.document.upsert({
      where: { collection_id: { collection: body.coll, id: body.id } },
      create: { collection: body.coll, id: body.id, data: body.data as Prisma.InputJsonValue, updatedAt: now(), updatedBy: user.id },
      update: { data: body.data as Prisma.InputJsonValue, updatedAt: now(), updatedBy: user.id },
    });
    this.events.broadcast(body.coll, body.id, body.data);
    if (body.coll === 'members' && body.data.disabled && typeof body.data.accountId === 'string')
      this.events.kick(body.data.accountId);
    return { ok: true, data: body.data };
  }


  // Criação atômica do novo fluxo; calendários legados não são migrados implicitamente.
  private async createProductionCalendar(user: any, id: string, input: Record<string, any>) {
    const admin = this.access.level(user) >= 3;
    const month = String(input.month || '');
    const clientId = String(input.clientId || '');
    if (!/^[1-9]\d{3}-(0[1-9]|1[0-2])$/.test(month) || !segmentPattern.test(clientId) || id !== 'cal__' + clientId + '__' + month)
      throw new BadRequestException('invalid_calendar_reference');
    const arts = input.artCount ?? 8;
    const videos = input.videoCount ?? 4;
    if (!Number.isInteger(arts) || !Number.isInteger(videos) || arts < 8 || videos < 4 || arts + videos > 200)
      throw new BadRequestException('invalid_calendar_quantity');
    if (!admin && (arts !== 8 || videos !== 4)) throw new ForbiddenException('only_admin_can_increase_calendar_quantity');
    const [year, mon] = month.split('-').map(Number);
    const due = new Date(Date.UTC(year, mon - 2, 22)).toISOString().slice(0, 10);
    const stamp = new Date().toISOString();
    const result = await this.prisma.$transaction(async (tx) => {
      if (!admin) {
        const member = user.memberId ? await tx.document.findUnique({ where: { collection_id: { collection: 'members', id: user.memberId } } }) : null;
        const actor = member?.data as Record<string, any> | undefined;
        if (!actor || actor.disabled || actor.accountId !== user.id || !(actor.leader === true || actor.admin === true))
          throw new ForbiddenException('only_leadership_can_create_calendars');
      }
      const client = await tx.document.findUnique({ where: { collection_id: { collection: 'clients', id: clientId } } });
      const record = client?.data as Record<string, any> | undefined;
      if (!record || record.stage !== 'Fechado' || record.inactive) throw new BadRequestException('invalid_calendar_client');
      const artId = String(record.designerId || '');
      const videoEditorId = String(record.videoEditorId || '');
      const members = await tx.document.findMany({ where: { collection: 'members', id: { in: [artId, videoEditorId] } } });
      const active = new Map(members.map(m => [m.id, m.data as Record<string, any>]));
      if (!artId || !videoEditorId || !active.has(artId) || !active.has(videoEditorId) || active.get(artId)?.disabled || active.get(videoEditorId)?.disabled)
        throw new BadRequestException('calendar_requires_active_owners');
      if (!/design|audiovisual/i.test(String(active.get(videoEditorId)?.area || '')))
        throw new BadRequestException('video_editor_not_eligible');
      const label = new Intl.DateTimeFormat('pt-BR', { month: 'long', year: 'numeric', timeZone: 'UTC' }).format(new Date(Date.UTC(year, mon - 1, 1)));
      const monthLabel = label.charAt(0).toUpperCase() + label.slice(1);
      const tasks = [...Array.from({ length: arts }, (_, i) => ({ kind: 'art', number: i + 1, assigneeId: artId })),
        ...Array.from({ length: videos }, (_, i) => ({ kind: 'video', number: i + 1, assigneeId: videoEditorId }))].map(piece => {
        const number = String(piece.number).padStart(2, '0');
        const taskId = id + '__' + piece.kind + number;
        if (!segmentPattern.test(taskId)) throw new BadRequestException('invalid_calendar_task_id');
        return { id: taskId, data: {
          calendarId: id, calId: id, clientId, calendarPiece: piece.kind, pieceNumber: piece.number,
          title: (piece.kind === 'art' ? 'Arte ' : 'Vídeo ') + number + ' · Calendário de ' + monthLabel,
          assigneeId: piece.assigneeId, assigneeIds: [], due, status: 'Aberto', prioridade: 'Normal',
          tipo: 'Calendário', qtd: 1, files: [], createdAt: stamp.slice(0, 10), openedAt: stamp, createdBy: user.id,
          history: [{ s: 'Aberto', at: stamp, by: user.id, note: 'Gerada pelo calendário mensal' }],
        }};
      });
      const data = { clientId, month, copyId: artId, artId, videoEditorId, due, artCount: arts, videoCount: videos,
        productionVersion: 2, stage: 'producao', rounds: 0, createdAt: stamp, notes: String(input.notes || '').slice(0, 10000),
        posts: [], taskIds: tasks.map(t => t.id),
        history: [{ at: stamp, by: user.memberId || user.id, k: 'criado', to: 'producao', note: 'Produção iniciada com tarefas vinculadas' }] };
      // create, não upsert: a chave única impede duplicidade inclusive em requisições concorrentes.
      await tx.document.create({ data: { collection: 'calendars', id, data, updatedAt: now(), updatedBy: user.id } });
      await tx.document.createMany({ data: tasks.map(t => ({ collection: 'todos', id: t.id, data: t.data, updatedAt: now(), updatedBy: user.id })) });
      return { data, tasks };
    });
    this.events.broadcast('calendars', id, result.data);
    for (const task of result.tasks) this.events.broadcast('todos', task.id, task.data);
    return { ok: true, data: result.data };
  }


  private async updateProductionPiece(user: any, id: string, input: Record<string, any>) {
    const stamp = new Date().toISOString();
    const result = await this.prisma.$transaction(async tx => {
      const row = await tx.document.findUnique({ where: { collection_id: { collection: 'todos', id } } });
      const before = row?.data as Record<string, any> | undefined;
      if (!before || !['art', 'video'].includes(before.calendarPiece)) throw new BadRequestException('invalid_calendar_piece');
      const member = user.memberId ? await tx.document.findUnique({ where: { collection_id: { collection: 'members', id: user.memberId } } }) : null;
      const actor = member?.data as Record<string, any> | undefined;
      const linked = !!actor && !actor.disabled && actor.accountId === user.id;
      const leader = this.access.level(user) >= 3 || (linked && (actor!.leader === true || actor!.admin === true));
      const assigned = linked && user.memberId === before.assigneeId;
      if (!leader && !assigned) throw new ForbiddenException('calendar_piece_permission_denied');
      // Serializar as aprovações do mesmo calendário antes de ler o conjunto de peças.
      await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtext(${String(before.calendarId)}))`;
      const fresh = await tx.document.findUnique({ where: { collection_id: { collection: 'todos', id } } });
      if (!fresh || !fresh.data) throw new BadRequestException('invalid_calendar_piece');
      Object.assign(before, fresh.data);
      const from = String(before.status), to = String(input.status || from);
      const data: Record<string, any> = { ...before };
      if (to !== from) {
        const execute = assigned || leader;
        const valid = (execute && from === 'Aberto' && to === 'Em execução')
          || (execute && ['Em execução', 'Em ajustes'].includes(from) && to === 'Aguardando aprovação')
          || (leader && !assigned && before.submittedBy !== user.id && from === 'Aguardando aprovação' && ['Concluída', 'Em ajustes'].includes(to));
        if (!valid) throw new ForbiddenException('invalid_calendar_piece_transition');
        data.status = to;
        if (to === 'Aguardando aprovação') {
          if (!Array.isArray(before.files) || !before.files.length) throw new BadRequestException('calendar_piece_requires_attachment');
          const deadline = new Date(stamp);
          for (let count = 0; count < 4;) {
            deadline.setUTCDate(deadline.getUTCDate() + 1);
            if (deadline.getUTCDay() !== 0 && deadline.getUTCDay() !== 6) count++;
          }
          data.approvalDue = deadline.toISOString().slice(0, 10);
          data.submittedAt = stamp;
          data.submittedBy = user.id;
          for (const key of ['pieceFormat', 'head', 'subhead']) if (typeof input[key] === 'string') data[key] = input[key].slice(0, 2000);
        }
        if (to === 'Concluída') { data.doneAt = stamp.slice(0, 10); data.approvedAt = stamp; data.approvedBy = user.id; }
        if (to === 'Em ajustes') {
          const comment = Array.isArray(input.comments) ? input.comments[input.comments.length - 1] : null;
          const reason = String(comment?.text || '').trim();
          if (reason.length < 3) throw new BadRequestException('calendar_piece_requires_adjustment_reason');
          data.rounds = (Number(before.rounds) || 0) + 1;
          data.previousFiles = before.files || [];
          data.files = [];
          data.comments = [...(Array.isArray(before.comments) ? before.comments : []), { text: reason.slice(0, 10000), by: user.id, at: stamp, kind: 'Ajustes solicitados' }];
        }
        data.history = [...(Array.isArray(before.history) ? before.history : []), { s: to, at: stamp, by: user.id }].slice(-200);
      } else if (Array.isArray(input.files) && ['Aberto', 'Em execução', 'Em ajustes'].includes(from)) {
        const known = new Set((Array.isArray(before.files) ? before.files : []).map((file: any) => file.assetId));
        const added = input.files.filter((file: any) => file && typeof file.assetId === 'string' && !known.has(file.assetId));
        for (const file of added) {
          const asset = await tx.asset.findUnique({ where: { id: file.assetId } });
          if (!asset || asset.owner !== user.id || asset.clientId !== before.clientId) throw new ForbiddenException('invalid_calendar_piece_attachment');
          known.add(file.assetId);
        }
        data.files = [...(Array.isArray(before.files) ? before.files : []), ...added.map((file: any) => ({ assetId: file.assetId, name: String(file.name || '').slice(0, 500), type: String(file.type || '').slice(0, 200), at: stamp, by: user.id }))];
      }
      await tx.document.update({ where: { collection_id: { collection: 'todos', id } }, data: { data: data as Prisma.InputJsonValue, updatedAt: now(), updatedBy: user.id } });
      let calendar: Record<string, any> | null = null;
      let copyTask: Record<string, any> | null = null;
      if (to === 'Concluída' && from !== to) {
        const calendarId = String(before.calendarId);
        const parent = await tx.document.findUnique({ where: { collection_id: { collection: 'calendars', id: calendarId } } });
        const c = parent?.data as Record<string, any> | undefined;
        if (c?.productionVersion === 2 && ['producao','ajustes_cliente'].includes(c.stage) && Array.isArray(c.taskIds) && c.taskIds.length > 0) {
          const rows = await tx.document.findMany({ where: { collection: 'todos', id: { in: c.taskIds } } });
          const pieces = rows.map(r => ({ ...(r.data as Record<string, any>), id: r.id }) as Record<string, any>);
          if (pieces.length === c.taskIds.length && pieces.every(p => p.status === 'Concluída' && p.calendarId === calendarId)) {
            if (c.stage === 'ajustes_cliente') {
              const copyId = String(c.copyTaskId || '');
              const copyRow = await tx.document.findUnique({where:{collection_id:{collection:'todos',id:copyId}}});
              const previousCopy = copyRow?.data as Record<string,any> | undefined;
              if (!previousCopy?.calendarCopy || previousCopy.calendarId!==calendarId || copyId!==calendarId+'__copy') throw new BadRequestException('invalid_copy_task');
              const changed = new Set((c.clientResponses||[]).filter((r:any)=>r.decision==='changes'&&['art','both'].includes(r.adjustmentType)).map((r:any)=>r.id));
              const posts = (c.posts||[]).map((p:any)=>{
                if (!changed.has(p.id)) return p;
                const piece = pieces.find(x=>x.id===p.taskId);
                if (!piece) throw new BadRequestException('invalid_calendar_piece');
                return {...p,files:piece.files||[],format:piece.pieceFormat||p.format,head:piece.head||p.head,subhead:piece.subhead||p.subhead};
              });
              copyTask = {...previousCopy,status:'Em ajustes',doneAt:'',history:[...(previousCopy.history||[]),{s:'Em ajustes',at:stamp,by:user.id,note:'Peças corrigidas e aprovadas'}],comments:[...(previousCopy.comments||[]),...(c.clientResponses||[]).filter((r:any)=>r.decision==='changes').map((r:any)=>({text:r.comment,at:stamp,by:'client:'+String(r.name||''),kind:'Ajustes do cliente'}))]};
              await tx.document.update({where:{collection_id:{collection:'todos',id:copyId}},data:{data:copyTask as Prisma.InputJsonValue,updatedAt:now(),updatedBy:user.id}});
              calendar = {...c,stage:'copy',posts,history:[...(c.history||[]),{at:stamp,by:user.id,k:'etapa',to:'copy'}]};
              await tx.document.update({where:{collection_id:{collection:'calendars',id:calendarId}},data:{data:calendar as Prisma.InputJsonValue,updatedAt:now(),updatedBy:user.id}});
            } else {
            const client = await tx.document.findUnique({ where: { collection_id: { collection: 'clients', id: c.clientId } } });
            const cl = (client?.data || {}) as Record<string, any>;
            const [year, month] = String(c.month).split('-').map(Number);
            const weekdays = ['dom','seg','ter','qua','qui','sex','sab'];
            const dates: string[] = [];
            for (let day = 1; day <= new Date(Date.UTC(year, month, 0)).getUTCDate(); day++) {
              const date = new Date(Date.UTC(year, month - 1, day));
              if (Array.isArray(cl.postingDays) && cl.postingDays.includes(weekdays[date.getUTCDay()])) dates.push(date.toISOString().slice(0,10));
            }
            const ordered = pieces.sort((a,b) => String(a.calendarPiece).localeCompare(String(b.calendarPiece)) || Number(a.pieceNumber)-Number(b.pieceNumber));
            const posts = ordered.map((p,i) => ({ id: p.id, taskId: p.id, files: p.files || [], format: p.pieceFormat || '', head: p.head || '', subhead: p.subhead || '', caption: '', cta: '', hashtags: '', slides: '', date: dates[i] || '', time: /^([01]\\d|2[0-3]):[0-5]\\d$/.test(String(cl.postingTime || '')) ? cl.postingTime : '12:00' }));
            const copyId = calendarId + '__copy';
            copyTask = { calendarCopy: true, calendarId, clientId: c.clientId, title: 'Copy do calendário', assigneeId: c.copyId || c.artId, assigneeIds: [], status: 'Aberto', tipo: 'Calendário', createdBy: user.id, createdAt: stamp.slice(0,10), openedAt: stamp, files: [], history: [{ s:'Aberto', at:stamp, by:user.id }] };
            await tx.document.create({ data: { collection:'todos', id:copyId, data:copyTask as Prisma.InputJsonValue, updatedAt:now(), updatedBy:user.id } });
            calendar = { ...c, stage:'copy', copyTaskId:copyId, posts, history:[...(c.history || []), { at:stamp, by:user.id, k:'etapa', to:'copy' }] };
            await tx.document.update({ where:{collection_id:{collection:'calendars',id:calendarId}}, data:{data:calendar as Prisma.InputJsonValue,updatedAt:now(),updatedBy:user.id} });
            }
          }
        }
      }
      return { data, calendar, copyTask };
    });
    this.events.broadcast('todos', id, result.data);
    if (result.calendar) this.events.broadcast('calendars', result.data.calendarId, result.calendar);
    if (result.copyTask) this.events.broadcast('todos', result.data.calendarId + '__copy', result.copyTask);
    return { ok: true, data: result.data };
  }


  private async updateCalendarCopy(user: any, id: string, input: Record<string, any>) {
    const stamp = new Date().toISOString();
    const result = await this.prisma.$transaction(async tx => {
      const initial = await tx.document.findUnique({where:{collection_id:{collection:'todos',id}}});
      const t = initial?.data as Record<string,any> | undefined;
      if (!t?.calendarCopy) throw new BadRequestException('invalid_copy_task');
      const calendarId = String(t.calendarId);
      await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtext(${calendarId}))`;
      const row = await tx.document.findUnique({where:{collection_id:{collection:'todos',id}}});
      const task = row?.data as Record<string,any> | undefined;
      const parent = await tx.document.findUnique({where:{collection_id:{collection:'calendars',id:calendarId}}});
      const c = parent?.data as Record<string,any> | undefined;
      if (!task?.calendarCopy || !c || c.stage !== 'copy' || c.copyTaskId !== id) throw new BadRequestException('copy_not_editable');
      const member = user.memberId ? await tx.document.findUnique({where:{collection_id:{collection:'members',id:user.memberId}}}) : null;
      const actor = member?.data as Record<string,any> | undefined;
      if (this.access.level(user)<3 && (!actor || actor.disabled || actor.accountId!==user.id || task.assigneeId!==user.memberId)) throw new ForbiddenException('copy_permission_denied');
      const action = input.copyAction;
      if (!['start','draft','submit'].includes(action)) throw new BadRequestException('invalid_copy_action');
      const posts = Array.isArray(c.posts) ? c.posts : [];
      let edited = posts;
      if (action !== 'start') {
        if (!Array.isArray(input.copyPosts) || input.copyPosts.length!==posts.length || new Set(input.copyPosts.map((p:any)=>p.id)).size!==posts.length) throw new BadRequestException('invalid_copy_posts');
        const byId = new Map(input.copyPosts.map((p:any)=>[p.id,p]));
        edited = posts.map((p:any)=>{
          const incoming = byId.get(p.id) as any;
          if (!incoming) throw new BadRequestException('invalid_copy_post');
          if ((c.clientResponses||[]).some((r:any)=>r.id===p.id&&r.decision==='approved')) return p;
          const next = {...p};
          for (const key of ['format','head','subhead','caption','cta','hashtags','slides','date','time']) next[key] = String(incoming[key] || '').slice(0,10000);
          const date = new Date(next.date+'T12:00:00Z');
          if (next.date && (!/^\\d{4}-\\d{2}-\\d{2}$/.test(next.date) || !next.date.startsWith(c.month+'-') || !Number.isFinite(date.getTime()) || date.toISOString().slice(0,10)!==next.date)) throw new BadRequestException('invalid_copy_date');
          if (next.time && !/^([01]\\d|2[0-3]):[0-5]\\d$/.test(next.time)) throw new BadRequestException('invalid_copy_time');
          if (action==='submit' && (!next.date || !next.caption.trim())) throw new BadRequestException('copy_requires_caption_and_date');
          return next;
        });
      }
      const done = action==='submit';
      const updated = {...task,status:done?'Concluída':'Em execução',...(done?{doneAt:stamp.slice(0,10)}:{})};
      const calendar = {...c,posts:edited,stage:done?'revisao_interna':'copy',...(done?{copySubmittedAt:stamp,copySubmittedBy:user.id}: {})};
      await tx.document.update({where:{collection_id:{collection:'todos',id}},data:{data:updated as Prisma.InputJsonValue,updatedAt:now(),updatedBy:user.id}});
      await tx.document.update({where:{collection_id:{collection:'calendars',id:calendarId}},data:{data:calendar as Prisma.InputJsonValue,updatedAt:now(),updatedBy:user.id}});
      return {updated,calendar,calendarId};
    });
    this.events.broadcast('todos',id,result.updated);
    this.events.broadcast('calendars',result.calendarId,result.calendar);
    return {ok:true,data:result.updated};
  }


  private async returnCalendarCopy(user: any, id: string, input: Record<string, any>) {
    const reason = String(input.reason || '').trim();
    if (reason.length < 3 || reason.length > 10000) throw new BadRequestException('copy_review_requires_reason');
    const stamp = new Date().toISOString();
    const result = await this.prisma.$transaction(async tx => {
      await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtext(${id}))`;
      const member = user.memberId ? await tx.document.findUnique({where:{collection_id:{collection:'members',id:user.memberId}}}) : null;
      const actor = member?.data as Record<string,any> | undefined;
      if (this.access.level(user)<3 && (!actor || actor.disabled || actor.accountId!==user.id || !(actor.leader===true || actor.admin===true)))
        throw new ForbiddenException('only_leadership_can_review_copy');
      const row = await tx.document.findUnique({where:{collection_id:{collection:'calendars',id}}});
      const c = row?.data as Record<string,any> | undefined;
      if (c?.productionVersion!==2 || c.stage!=='revisao_interna' || !c.copyTaskId) throw new BadRequestException('copy_not_in_review');
      const taskRow = await tx.document.findUnique({where:{collection_id:{collection:'todos',id:c.copyTaskId}}});
      const t = taskRow?.data as Record<string,any> | undefined;
      if (!t?.calendarCopy || t.calendarId!==id) throw new BadRequestException('invalid_copy_task');
      const task = {...t,status:'Em ajustes',doneAt:'',comments:[...(t.comments||[]),{text:reason,at:stamp,by:user.id,kind:'Correção na copy'}],history:[...(t.history||[]),{s:'Em ajustes',at:stamp,by:user.id,note:reason}]};
      const calendar = {...c,stage:'copy',copyReviewReason:reason,copyReviewedAt:stamp,copyReviewedBy:user.id,history:[...(c.history||[]),{k:'ajuste',to:'copy',at:stamp,by:user.id,note:reason}]};
      await tx.document.update({where:{collection_id:{collection:'todos',id:c.copyTaskId}},data:{data:task as Prisma.InputJsonValue,updatedAt:now(),updatedBy:user.id}});
      await tx.document.update({where:{collection_id:{collection:'calendars',id}},data:{data:calendar as Prisma.InputJsonValue,updatedAt:now(),updatedBy:user.id}});
      return {calendar,task,taskId:String(c.copyTaskId)};
    });
    this.events.broadcast('todos',result.taskId,result.task);
    this.events.broadcast('calendars',id,result.calendar);
    return {ok:true,data:result.calendar};
  }


  private async updateCalendarProgramming(user: any, id: string, input: Record<string, any>) {
    const stamp = new Date().toISOString();
    const result = await this.prisma.$transaction(async tx => {
      await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtext(${id}))`;
      const member = user.memberId ? await tx.document.findUnique({where:{collection_id:{collection:'members',id:user.memberId}}}) : null;
      const actor = member?.data as Record<string,any> | undefined;
      const linked = !!actor && !actor.disabled && actor.accountId===user.id;
      const leader = this.access.level(user)>=3 || (linked && (actor!.leader===true || actor!.admin===true));
      const attendance = linked && ['relacionamento','atendimento'].includes(String(actor!.area||'').trim().toLowerCase());
      if (!leader && !attendance) throw new ForbiddenException('only_attendance_can_program_calendar');
      const row = await tx.document.findUnique({where:{collection_id:{collection:'calendars',id}}});
      const c = row?.data as Record<string,any> | undefined;
      const p = c?.programming;
      if (c?.productionVersion!==2 || !p || !Array.isArray(p.posts) || !p.posts.length) throw new BadRequestException('calendar_not_ready_to_program');
      const ids = new Set<string>(p.posts.map((post:any)=>String(post.id)));
      const checked = new Set<string>((p.checkedPostIds||[]).filter((postId:string)=>ids.has(postId)));
      const action = input.programmingAction;
      let programming: Record<string,any> = {...p};
      let notice: {collection:string;id:string;data:Record<string,any>} | null = null;
      if (action==='toggle') {
        if (!['pronto_programar','subindo_mlabs'].includes(p.status) || !ids.has(input.postId) || typeof input.checked!=='boolean') throw new BadRequestException('invalid_programming_check');
        if (input.checked) checked.add(input.postId); else checked.delete(input.postId);
        programming = {...p,checkedPostIds:[...checked],status:checked.size?'subindo_mlabs':'pronto_programar',updatedAt:stamp,updatedBy:user.id};
      } else if (action==='confirm') {
        if (p.status!=='subindo_mlabs' || checked.size!==ids.size || input.confirm!==true) throw new BadRequestException('programming_requires_all_posts');
        const members = await tx.document.findMany({where:{collection:'members'}});
        const active = members.map(m=>({...(m.data as Record<string,any>),id:m.id}) as Record<string,any>).filter(m=>!m.disabled);
        const clientRow = await tx.document.findUnique({where:{collection_id:{collection:'clients',id:String(c.clientId)}}});
        const client = (clientRow?.data||{}) as Record<string,any>;
        const relationship = active.find(m=>m.id===client.relId) || active.find(m=>String(m.area).toLowerCase()==='relacionamento') || active.find(m=>m.id===client.ownerId);
        const recipientIds = new Set([...active.filter(m=>m.admin||m.leader===true).map(m=>m.id),c.artId,c.videoEditorId,relationship?.id].filter(Boolean));
        const recipients = active.filter(m=>recipientIds.has(m.id));
        const men = recipients.map(m=>({id:m.id,t:'@'+String(m.name||m.id)}));
        const dates = p.posts.map((post:any)=>String(post.date||'')).filter(Boolean).sort();
        const observation = String(input.observation||'').trim().slice(0,2000);
        const count = (Number(p.confirmationCount)||0)+1;
        const msgId = 'mlabs_'+createHash('sha256').update(id+':'+count).digest('hex').slice(0,40);
        const collection = 'cm/'+user.id+'/m';
        const text = ['✅ '+String(client.name||'Cliente')+' · '+String(c.month)+' — Subiu no mLabs',String(p.posts.length)+' publicações · '+(dates[0]||'')+' a '+(dates[dates.length-1]||''),...(observation?['Observação: '+observation]:[]),men.map(m=>m.t).join(' ')].filter(Boolean).join('\n').slice(0,4000);
        const message = {ch:'geral',at:stamp,by:user.memberId||'',lvl:'normal',sys:true,text,men,files:[],link:{act:'cal-open',id}};
        await tx.document.create({data:{collection,id:msgId,data:message as Prisma.InputJsonValue,updatedAt:now(),updatedBy:user.id}});
        notice = {collection,id:msgId,data:message};
        programming = {...p,status:'subiu_mlabs',confirmedAt:stamp,confirmedBy:user.id,confirmedByMemberId:user.memberId||'',observation,confirmationCount:count,noticeId:msgId,noticeCollection:collection,recipientIds:recipients.map(m=>m.id)};
      } else if (action==='reopen') {
        if (!leader || p.status!=='subiu_mlabs') throw new ForbiddenException('only_leadership_can_reopen_programming');
        const {confirmedAt,confirmedBy,confirmedByMemberId,observation,noticeId,noticeCollection,recipientIds,...rest}=p;
        programming = {...rest,status:'subindo_mlabs',reopenedAt:stamp,reopenedBy:user.id};
      } else throw new BadRequestException('invalid_programming_action');
      const calendar = {...c,programming,history:[...(c.history||[]),{k:'programacao',action,at:stamp,by:user.id,to:programming.status}].slice(-200)};
      await tx.document.update({where:{collection_id:{collection:'calendars',id}},data:{data:calendar as Prisma.InputJsonValue,updatedAt:now(),updatedBy:user.id}});
      return {calendar,notice};
    });
    this.events.broadcast('calendars',id,result.calendar);
    if(result.notice)this.events.broadcast(result.notice.collection,result.notice.id,result.notice.data);
    return {ok:true,data:result.calendar};
  }

  @Post('db/delete')
  @HttpCode(200)
  async remove(@Body() body: any, @Req() req: Request) {
    const { user } = await this.auth.requireReady(req);
    if (!this.access.validCollection(body?.coll) || !segmentPattern.test(String(body?.id || ''))) throw new BadRequestException('invalid_argument');
    if (!this.access.can(user, `${body.coll}/${body.id}`, 'write')) throw new ForbiddenException('permission_denied');
    if (body.coll === 'members' && this.access.level(user) < 3) throw new ForbiddenException('permission_denied');
    if (body.coll === 'todos' && this.access.level(user) < 3) {
      const member = user.memberId ? await this.prisma.document.findUnique({ where: { collection_id: { collection: 'members', id: user.memberId } } }) : null;
      const record = member?.data as Record<string, unknown> | undefined;
      if (!record || record.disabled || record.accountId !== user.id || !(record.leader === true || record.admin === true)) throw new ForbiddenException('only_leadership_can_delete_tasks');
    }
    const deletedMember = body.coll === 'members'
      ? await this.prisma.document.findUnique({ where: { collection_id: { collection: body.coll, id: body.id } } })
      : null;
    await this.prisma.document.deleteMany({ where: { collection: body.coll, id: body.id } });
    if (typeof (deletedMember?.data as any)?.accountId === 'string')
      this.events.kick((deletedMember!.data as any).accountId);
    this.events.broadcast(body.coll, body.id, null); return { ok: true };
  }

  // 'clients' são documentos JSONB no Terzo. Não existem tabelas SQL client/member;
  // registra as trocas no mesmo documento para preservar IDs e histórico existente.
  private async validatePortfolioWrite(user: any, collection: string, id: string, data: Record<string, unknown>) {
    if (collection !== 'clients') return;
    const current = await this.prisma.document.findUnique({ where: { collection_id: { collection, id } } });
    const before = (current?.data || {}) as Record<string, any>;
    const keys = ['designerId', 'videoEditorId'] as const;
    const changed = keys.filter((key) => String(data[key] || '') !== String(before[key] || ''));
    if (changed.length && this.access.level(user) < 3) throw new ForbiddenException('only_admin_can_change_client_owners');
    // O histórico é exclusivamente do servidor. Descartar qualquer cópia enviada
    // pelo navegador (inclusive uma cópia antiga) sem bloquear edições do perfil.
    // Alterações de responsáveis continuam sujeitas à autorização acima e são
    // registradas abaixo a partir dos valores persistidos.
    data.ownerHistory = Array.isArray(before.ownerHistory) ? before.ownerHistory : [];
    if (!changed.length) return;
    const actors = await this.prisma.document.findMany({ where: { collection: 'members' } });
    const active = new Map(actors.map((row) => [row.id, row.data as Record<string, any>]));
    for (const key of changed) {
      const target = String(data[key] || '');
      if (target && (!active.has(target) || active.get(target)?.disabled)) throw new BadRequestException('invalid_or_inactive_client_owner');
      if (target && key === 'videoEditorId') {
        const person = active.get(target)!;
        if (!/audiovisual|design/i.test(String(person.area || '').toLowerCase()))
          throw new BadRequestException('video_editor_not_eligible');
      }
    }
    const stamp = new Date().toISOString();
    data.ownerHistory = [...(Array.isArray(before.ownerHistory) ? before.ownerHistory : []),
      ...changed.map((key) => ({ role: key === 'designerId' ? 'designer' : 'video_editor',
        fromId: String(before[key] || ''), toId: String(data[key] || ''),
        changedBy: user.id, changedAt: stamp }))].slice(-200);
  }

  private async validateTaskAndPublishing(user: any, collection: string, id: string, data: Record<string, any>) {
    if (collection !== 'todos' && collection !== 'creatives') return;
    const beforeRow = await this.prisma.document.findUnique({ where: { collection_id: { collection, id } } });
    const before = beforeRow?.data as Record<string, any> | undefined;
    const nowServer = new Date().toISOString();
    if (collection === 'todos') {
      if (this.access.level(user) < 3) {
        const member = user.memberId ? await this.prisma.document.findUnique({where:{collection_id:{collection:'members',id:user.memberId}}}) : null;
        const profile = member?.data as Record<string,any> | undefined;
        if (!profile || profile.disabled || profile.accountId !== user.id) throw new ForbiddenException('task_member_required');
        const leader = profile.leader === true || profile.admin === true;
        if (!leader) {
          if (!before) {
            if (data.assigneeId !== user.memberId || (Array.isArray(data.assigneeIds) && data.assigneeIds.some((v:unknown)=>v!==user.memberId)) || data.status !== 'Aberto' || data.calendarId || data.calId || data.projectId)
              throw new ForbiddenException('members_can_only_create_own_open_tasks');
          } else {
            const assigned = before.assigneeId===user.memberId || (Array.isArray(before.assigneeIds) && before.assigneeIds.includes(user.memberId));
            if (!assigned) throw new ForbiddenException('task_not_assigned_to_member');
            for (const key of ['assigneeId','assigneeIds','calendarId','calId','projectId','execFor','designerId','videoEditorId','editor2Id']) {
              if (JSON.stringify(data[key]??null)!==JSON.stringify(before[key]??null)) throw new ForbiddenException('only_leadership_can_reassign_tasks');
            }
            const from=String(before.status||'Aberto'), to=String(data.status||from);
            if (from!==to) {
              const allowed = (['Aberto','Em execução','Em ajustes','Aguardando cliente'].includes(from) && ['Em execução','Aguardando aprovação','Aguardando cliente'].includes(to));
              if (!allowed) throw new ForbiddenException('only_leadership_can_close_tasks');
            }
            if (['Concluída','Aprovado','Entregue'].includes(from)) throw new ForbiddenException('only_leadership_can_edit_closed_tasks');
          }
        }
      }
      // O formulário atual é opt-in: tarefas antigas sem execFor continuam editáveis.
      if (data.execFor !== undefined) {
        if (!['designer', 'editor', 'editor2', 'outro'].includes(data.execFor)) throw new BadRequestException('invalid_task_route');
        const mapped: Record<string, string> = {
          designer: String(data.designerId || ''), editor: String(data.videoEditorId || ''),
          editor2: String(data.editor2Id || ''), outro: String(data.assigneeId || ''),
        };
        if (!data.assigneeId || mapped[data.execFor] !== data.assigneeId) throw new BadRequestException('invalid_task_assignee');
        if (!data.title || typeof data.title !== 'string' || data.title.length > 500) throw new BadRequestException('invalid_task_title');
        if (data.editor2Id && data.editor2Id === data.videoEditorId) throw new BadRequestException('duplicate_video_editor');
        if (data.urgent && !/^\d{4}-\d{2}-\d{2}$/.test(data.due || '')) throw new BadRequestException('urgent_requires_due');
        const ids = [data.assigneeId, data.designerId, data.videoEditorId, data.editor2Id, ...(Array.isArray(data.assigneeIds) ? data.assigneeIds : [])].filter(Boolean);
        const members = await this.prisma.document.findMany({ where: { collection: 'members', id: { in: ids } } });
        const active = new Map(members.map((row) => [row.id, row.data as Record<string, any>]));
        if (!active.has(data.assigneeId) || active.get(data.assigneeId)?.disabled) throw new BadRequestException('assignee_not_active');
        if (ids.some((memberId: string) => !active.has(memberId) || active.get(memberId)?.disabled)) throw new BadRequestException('invalid_task_member');
        for (const editorId of [data.videoEditorId, data.editor2Id].filter(Boolean)) {
          const member = active.get(editorId)!;
          if (!/audiovisual|design/i.test(String(member.area || '').toLowerCase()))
            throw new BadRequestException('video_editor_not_eligible');
        }
        if (Array.isArray(data.assigneeIds)) data.assigneeIds = [...new Set(data.assigneeIds.filter((v: unknown) => v !== data.assigneeId))];
      }
      if (!beforeRow) {
        data.createdBy = user.id;
        data.openedAt = nowServer;
        data.history = [{ s: 'Aberto', at: nowServer, by: user.id, note: 'Tarefa criada' }];
      } else if (data.assigneeId !== before?.assigneeId || data.due !== before?.due) {
        data.history = [...(Array.isArray(before?.history) ? before!.history : []), {
          s: before?.status || 'Aberto', at: nowServer, by: user.id,
          note: 'Executor ' + String(before?.assigneeId || '—') + ' → ' + String(data.assigneeId || '—') +
                '; prazo ' + String(before?.due || '—') + ' → ' + String(data.due || '—'),
        }].slice(-60);
      }
      if (beforeRow) data.createdBy = before?.createdBy || user.id;
    } else {
      const from = String(before?.status || '');
      const to = String(data.status || '');
      const changed = to !== from;
      const tracked = ['scheduledFor', 'scheduledBy', 'publishedAt', 'publishedBy'];
      if (beforeRow) {
        for (const key of tracked) {
          if (!changed && data[key] !== undefined && JSON.stringify(data[key] || '') !== JSON.stringify(before?.[key] || ''))
            throw new ForbiddenException('publication_fields_are_server_managed');
          if (before?.[key] !== undefined && (data[key] === undefined || !changed)) data[key] = before[key];
        }
      }
      if (!changed || !['Programado', 'Publicado'].includes(to)) return;
      if (to === 'Publicado' && from === 'Programado') {
        data.scheduledFor = before?.scheduledFor;
        data.scheduledBy = before?.scheduledBy;
      }
      const member = user.memberId
        ? await this.prisma.document.findUnique({ where: { collection_id: { collection: 'members', id: user.memberId } } })
        : null;
      const area = String((member?.data as any)?.area || '');
      if (this.access.level(user) < 3 && area !== 'Relacionamento') throw new ForbiddenException('only_attendance_can_publish');
      if (to === 'Programado') {
        if (from !== 'Aprovado' || !data.scheduledFor || !Number.isFinite(Date.parse(String(data.scheduledFor))))
          throw new BadRequestException('publication_must_be_approved_and_scheduled');
        data.scheduledBy = user.id;
        data.scheduledFor = new Date(data.scheduledFor).toISOString();
      } else {
        if (!['Aprovado', 'Programado'].includes(from)) throw new BadRequestException('publication_must_be_approved');
        if (data.confirmPublication !== true) throw new BadRequestException('manual_publication_confirmation_required');
        delete data.confirmPublication;
        data.publishedAt = nowServer;
        data.publishedBy = user.id;
      }
      data.statusAt = nowServer;
    }
  }

  private assetReferences(value: unknown, depth = 0): Set<string> {
    const found = new Set<string>();
    const visit = (node: unknown, level: number) => {
      if (level > 32 || node == null) return;
      if (typeof node === 'string') {
        const match = node.match(/(?:^|\/_blob\/)([a-f0-9]{32})(?:$|[?#])/);
        if (match) found.add(match[1]);
      } else if (Array.isArray(node)) {
        for (const item of node) visit(item, level + 1);
      } else if (typeof node === 'object') {
        for (const item of Object.values(node as Record<string, unknown>)) visit(item, level + 1);
      }
    };
    visit(value, depth);
    return found;
  }

  private async validateNewAssetReferences(user: any, collection: string, id: string, data: unknown) {
    if (this.access.level(user) >= 3) return;
    const proposed = this.assetReferences(data);
    if (!proposed.size) return;
    const previous = await this.prisma.document.findUnique({ where: { collection_id: { collection, id } } });
    const known = this.assetReferences(previous?.data);
    const added = [...proposed].filter((assetId) => !known.has(assetId));
    if (!added.length) return;
    const assets = await this.prisma.asset.findMany({
      where: { id: { in: added } }, select: { id: true, owner: true },
    });
    if (assets.some((asset) => asset.owner !== user.id)) throw new ForbiddenException('permission_denied');
  }

  private async validateSensitiveWrite(user: any, collection: string, id: string, data: Record<string, unknown>) {
    if (this.access.level(user) >= 3) return;
    if (collection === 'access_req') {
      if (id !== user.id || Object.keys(data).some((key) => !['name', 'email', 'at', 'lastAt', 'updatedAt', 'updatedBy', 'createdBy'].includes(key))
        || data.name !== user.name || data.email !== user.email
        || (data.at !== undefined && typeof data.at !== 'string')
        || (data.lastAt !== undefined && typeof data.lastAt !== 'string')
        || (data.updatedBy !== undefined && data.updatedBy !== user.id)
        || (data.createdBy !== undefined && data.createdBy !== user.id)
        || (data.updatedAt !== undefined && (typeof data.updatedAt !== 'string' || !Number.isFinite(Date.parse(data.updatedAt)) || Math.abs(Date.now() - Date.parse(data.updatedAt)) > 5 * 60_000)))
        throw new ForbiddenException('permission_denied');
    }
    if (collection === 'members') {
      if (id !== user.memberId) throw new ForbiddenException('permission_denied');
      const current = await this.prisma.document.findUnique({ where: { collection_id: { collection, id } } });
      if (!current || (current.data as any)?.accountId !== user.id) throw new ForbiddenException('permission_denied');
      const { lastSeen: _oldSeen, updatedAt: _oldUpdated, updatedBy: _oldBy, ...before } = current.data as Record<string, unknown>;
      const { lastSeen, updatedAt, updatedBy, ...after } = data;
      const timestamp = typeof lastSeen === 'string' ? Date.parse(lastSeen) : NaN;
      if (JSON.stringify(before) !== JSON.stringify(after) ||
        (updatedBy !== undefined && updatedBy !== user.id) ||
        (updatedAt !== undefined && (typeof updatedAt !== 'string' || !Number.isFinite(Date.parse(updatedAt)) || Math.abs(Date.now() - Date.parse(updatedAt)) > 5 * 60_000)) ||
        !Number.isFinite(timestamp) || Math.abs(Date.now() - timestamp) > 5 * 60_000)
        throw new ForbiddenException('permission_denied');
    }
  }

  @Get('events')
  async stream(@Req() req: Request, @Res() res: Response) {
    const current = await this.auth.requireReady(req);
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
    res.write('retry: 3000\n\nevent: ready\ndata: {}\n\n');
    const client = { response: res, user: current.user, hash: current.hash };
    this.events.add(client); res.on('close', () => this.events.remove(client));
  }

  @Get('users/profiles')
  async profiles(@Query('ids') value: string, @Req() req: Request) {
    await this.auth.requireReady(req);
    const ids = String(value || '').split(',').filter(Boolean).slice(0, 200);
    const users = await this.prisma.user.findMany({ where: { id: { in: ids } }, select: { id: true, name: true } });
    return Object.fromEntries(users.map((user) => [user.id, { name: user.name }]));
  }
}
