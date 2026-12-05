import type {Actor, Context, Order, WorkTicket} from '../model.js';
import type {Ledger} from '../ledger.js';
import {key, number, object, requireThat, role, text} from '../input.js';
import {acceptedQuote, orderFor, quotePieces} from '../orders/commitments.js';
import {usablePiece} from '../stock/intervals.js';
import {requireClear} from './interventions.js';
import {balance} from '../handoff/money.js';

export function garmentNumber(raw:unknown, quantity:number) {
  return number(raw,'衣件序号',1,quantity);
}

export function checkMaker(staff:ReadonlyMap<string,Actor>, person:unknown, order:Order) {
  const worker=staff.get(key(person,'承办人'));
  requireThat(worker && worker.role==='cutter' && worker.location===order.location,
    'maker','承办人须为本门店制作人员',422);
  return worker.id;
}

export function workFor(store:Ledger, order: string, garment: number) {
  return store.list('tickets',order).filter(t=>t.garment===garment);
}

export function createTicket(store:Ledger,ctx:Context,order:Order,detail:Pick<WorkTicket,
'id'|'garment'|'phase'|'previous'|'changes'|'assigned'>) {
  const ticket:WorkTicket={
    ...detail,
    order:order.id,
    state:'waiting',
    issuedAt:ctx.at,
    startedAt:null,
    completedAt:null,
    note:null
  };
  return store.insert('tickets',ticket,order.id);
}

export function cut(store:Ledger, ctx:Context, raw:unknown, staff:ReadonlyMap<string,Actor>) {
  role(ctx.actor,'cutter','manager');
  const d=object(raw,['order','garment','ticket','assigned','checkedPieces']);
  const order=orderFor(store,ctx,d.order);
  requireThat(['accepted','cutting','assembly','fitting'].includes(order.state),'cut-stage','当前生产阶段不可落剪');
  const quote=acceptedQuote(store,order);
  const garment=garmentNumber(d.garment,quote.quantity);
  const assigned=checkMaker(staff,d.assigned,order);
  requireClear(store,order.id,garment,'cut');
  requireThat(workFor(store,order.id,garment).length===0,'already-cut','该衣件已发工票');
  requireThat(balance(store,order.id).net>=quote.deposit,'deposit','尚未收齐约定定金');
  const pieces=quotePieces(store,quote).filter(p=>p.garment===garment);
  requireThat(Array.isArray(d.checkedPieces) && d.checkedPieces.every(v=>typeof v==='string'),
    'cut-pieces','须给出实际核对过的裁片',400);
  const observed=new Set(d.checkedPieces);
  requireThat(observed.size===pieces.length && pieces.every(p=>observed.has(p.id)),
    'cut-pieces','实物核对与冻结裁片范围不同');
  requireThat(pieces.every(p=>p.state==='reserved' && usablePiece(store,p)),
    'cut-stock','有裁片已被隔离、报疵或不再保留');
  for (const piece of pieces) {
    store.update('pieces',{...piece,state:'cut',cutAt:ctx.at});
  }
  const ticket=createTicket(store,ctx,order,{
    id:key(d.ticket,'车缝工票'),garment,phase:'assembly',previous:null,
    changes:pieces.map(p=>p.part),assigned
  });
  const first=['accepted','cutting'].includes(order.state);
  const last=quotePieces(store,quote).every(p=>p.state==='cut');
  const state=first ? last ? 'assembly' : 'cutting' : order.state;
  store.update('orders',{...order,state,updatedAt:ctx.at});
  return {ticket,cut:pieces.map(p=>({part:p.part,roll:p.roll,from:p.start,to:p.end})),state};
}

export function startTicket(store:Ledger,ctx:Context,raw:unknown) {
  role(ctx.actor,'cutter','manager');
  const d=object(raw,['ticket']);
  const ticket=store.get('tickets',key(d.ticket,'工票'));
  const order=orderFor(store,ctx,ticket.order);
  requireClear(store,order.id,ticket.garment,'work');
  requireThat(ticket.state==='waiting','ticket-state','工票已开始或已结');
  requireThat(ticket.assigned===ctx.actor.id || ctx.actor.role==='manager','ticket-owner','由实际领票人员办理',403);
  requireThat(order.state!=='cancelled' && order.state!=='delivered','order-state','此单已关闭');
  if (ticket.previous) {
    requireThat(store.get('tickets',ticket.previous).state==='done','ticket-prerequisite','前份工票尚未完成');
  }
  return store.update('tickets',{...ticket,state:'started',startedAt:ctx.at});
}

export function finishTicket(store:Ledger,ctx:Context,raw:unknown) {
  role(ctx.actor,'cutter','manager');
  const d=object(raw,['ticket','note']);
  const ticket=store.get('tickets',key(d.ticket,'工票'));
  const order=orderFor(store,ctx,ticket.order);
  requireClear(store,order.id,ticket.garment,'work');
  requireThat(ticket.state==='started','ticket-state','仅领票开工后可登记完工');
  requireThat(ticket.assigned===ctx.actor.id || ctx.actor.role==='manager','ticket-owner','由实际领票人员办理',403);
  const note=text(d.note,'完工说明');
  const done=store.update('tickets',{...ticket,state:'done',completedAt:ctx.at,note});
  store.update('orders',{...order,updatedAt:ctx.at});
  return done;
}

export function reassignTicket(store:Ledger,ctx:Context,raw:unknown,staff:ReadonlyMap<string,Actor>) {
  role(ctx.actor,'manager');
  const d=object(raw,['ticket','assigned','reason']);
  const ticket=store.get('tickets',key(d.ticket,'工票'));
  const target=orderFor(store,ctx,ticket.order);
  requireThat(ticket.state==='waiting','ticket-in-progress','需等待未开工的工作才能改派');
  const assigned=checkMaker(staff,d.assigned,target);
  requireThat(assigned!==ticket.assigned,'ticket-owner','已经由该承办人领办');
  return {ticket:store.update('tickets',{...ticket,assigned}),
    replaced:ticket.assigned,reason:text(d.reason,'改派说明')};
}
