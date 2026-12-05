import type {Actor, Checkpoint, Context, Fitting, Order} from '../model.js';
import type {Ledger} from '../ledger.js';
import {choice, key, list, number, object, requireThat, role, text, unique} from '../input.js';
import {acceptedQuote, orderFor} from '../orders/commitments.js';
import {readProfile} from '../orders/specification.js';
import {requireClear} from './interventions.js';
import {checkMaker, createTicket, garmentNumber, workFor} from './cutting.js';

export function rounds(store:Ledger, order:Order, garment:number) {
  return store.list('fittings',order.id).filter(r=>r.garment===garment).sort((a,b)=>a.round-b.round);
}

function adjustments(raw: unknown, allowed:string[]) {
  return unique(list(raw,0,12,item=>{
    const d=object(item,['part','delta','comment']);
    const part=key(d.part,'修整部位');
    requireThat(allowed.includes(part),'fitting-part','该版型没有这个部位',400);
    const delta=number(d.delta,'尺寸调整毫米',-160,160);
    requireThat(delta!==0,'fitting-delta','修整应有实际变动',400);
    return {part,delta,comment:text(d.comment,'试身观察')};
  }),x=>x.part);
}

export function recordFitting(store:Ledger,ctx:Context,raw:unknown,staff:ReadonlyMap<string,Actor>) {
  role(ctx.actor,'fitter','manager');
  const d=object(raw,['id','order','slot','garment','profile','outcome','adjustments'],['ticket','assigned']);
  const order=orderFor(store,ctx,d.order);
  requireThat(order.state==='assembly'||order.state==='fitting','fitting-stage','当前不能试身');
  const quote=acceptedQuote(store,order);
  const garment=garmentNumber(d.garment,quote.quantity);
  requireClear(store,order.id,garment,'fitting');
  const slot=store.get('appointments',key(d.slot,'试身预约'));
  requireThat(slot.order===order.id && slot.type==='fitting' && slot.state==='checked-in',
    'fitting-visit','须是这张订单已到店的试身预约');
  requireThat(slot.person===ctx.actor.id || ctx.actor.role==='manager','fitting-staff','须由现场试身人员登记',403);
  const previous=rounds(store,order,garment);
  requireThat(!previous.some(x=>x.slot===slot.id),'fitting-repeat','本预约已登记该件试穿');
  const related=workFor(store,order.id,garment);
  requireThat(related.some(t=>t.phase==='assembly' && t.state==='done'), 'assembly-needed','该件尚未完成组装');
  requireThat(related.every(t=>t.state==='done') && !related.some(t=>t.phase==='finish'),
    'pending-work','上一轮修整或本件收尾仍在办理');
  const pattern=store.get('patterns',quote.pattern);
  const profile=readProfile(store,key(d.profile,'试穿量体'),order.customer);
  const changes=adjustments(d.adjustments,pattern.parts.map(p=>p.code));
  const outcome=choice(d.outcome,['pass','adjust'],'试身结论');
  requireThat((outcome==='adjust')===Boolean(changes.length),'fitting-result','结论与部位修整记录不一致',400);
  const row:Fitting={
    id:key(d.id,'试身记录'),order:order.id,garment,slot:slot.id,round:previous.length+1,
    outcome,profile:profile.id,adjustments:changes,by:ctx.actor.id,at:ctx.at
  };
  let ticket=null;
  if (outcome==='adjust') {
    const parent=related.find(t=>!related.some(other=>other.previous===t.id));
    requireThat(parent,'ticket-history','没有可以接续的工票');
    ticket=createTicket(store,ctx,order,{
      id:key(d.ticket,'修整工票'),garment,phase:'adjustment',previous:parent.id,
      changes:changes.map(x=>x.part),assigned:checkMaker(staff,d.assigned,order)
    });
  } else {
    requireThat(d.ticket===undefined&&d.assigned===undefined,'fitting-pass','通过试身不产生修整工票',400);
  }
  store.insert('fittings',row,order.id);
  store.update('orders',{...order,state:'fitting',updatedAt:ctx.at});
  return {fitting:row,ticket,requiredRounds:pattern.fittings};
}

export function issueFinish(store:Ledger,ctx:Context,raw:unknown,staff:ReadonlyMap<string,Actor>) {
  role(ctx.actor,'cutter','manager');
  const d=object(raw,['order','garment','ticket','assigned']);
  const order=orderFor(store,ctx,d.order);
  requireThat(order.state==='fitting'||order.state==='finishing','finish-stage','试身未达到收尾条件');
  const quote=acceptedQuote(store,order);
  const garment=garmentNumber(d.garment,quote.quantity);
  requireClear(store,order.id,garment,'work');
  const prior=workFor(store,order.id,garment);
  requireThat(prior.every(v=>v.state==='done'),'finish-ticket','仍有工票未完成');
  const pattern=store.get('patterns',quote.pattern);
  const records=rounds(store,order,garment);
  const last=records.at(-1);
  requireThat(last?.outcome==='pass' && records.length>=pattern.fittings,
    'fit-gate','需要完成规定试身次数且最后一次通过');
  if (prior.some(v=>v.phase==='finish')) {
    const current=currentCheck(store,order.id,garment);
    requireThat(current?.result==='reject','finish-already','原收尾未经驳回，不能重复办理');
  }
  const parent=prior.find(t=>!prior.some(x=>x.previous===t.id));
  requireThat(parent,'missing-work','没有上游工票');
  const previousCheck=currentCheck(store,order.id,garment);
  const ticket=createTicket(store,ctx,order,{
    id:key(d.ticket,'收尾工票'),garment,phase:'finish',previous:parent.id,
    changes:previousCheck?.result==='reject'?previousCheck.issues.map(x=>x.part):pattern.parts.map(p=>p.code),
    assigned:checkMaker(staff,d.assigned,order)
  });
  const all=Array.from({length:quote.quantity},(_,i)=>i+1).every(n=>
    workFor(store,order.id,n).some(t=>t.phase==='finish'));
  store.update('orders',{...order,state:all?'finishing':order.state,updatedAt:ctx.at});
  return ticket;
}

export function currentFinish(store:Ledger,order:string,garment:number) {
  const stream=workFor(store,order,garment);
  return stream.find(t=>t.phase==='finish'&&!stream.some(row=>row.previous===t.id));
}

export function currentCheck(store:Ledger,order:string,garment:number) {
  const ticket=currentFinish(store,order,garment);
  return store.list('checks',order).find(c=>c.ticket===ticket?.id);
}

export function recordCheck(store:Ledger,ctx:Context,raw:unknown) {
  role(ctx.actor,'inspector','manager');
  const d=object(raw,['id','order','garment','ticket','result','issues']);
  const order=orderFor(store,ctx,d.order);
  requireThat(['fitting','finishing'].includes(order.state),'check-stage','只有制作结束后可以质验');
  const quote=acceptedQuote(store,order);
  const garment=garmentNumber(d.garment,quote.quantity);
  requireClear(store,order.id,garment,'quality');
  const ticket=currentFinish(store,order.id,garment);
  requireThat(ticket?.state==='done' && ticket.id===d.ticket,'check-ticket','须核对本件最后一次实际完工票');
  requireThat(ticket.assigned!==ctx.actor.id,'check-independent','不能验收自己承办的工票',403);
  requireThat(!currentCheck(store,order.id,garment),'check-repeat','该次工票已经质验');
  const pattern=store.get('patterns',quote.pattern);
  const issues=unique(list(d.issues,0,12,v=>{
    const row=object(v,['part','reason']);
    const part=key(row.part,'质验部位');
    requireThat(pattern.parts.some(p=>p.code===part),'check-part','版型没有对应部位');
    return {part,reason:text(row.reason,'质验结果')};
  }),v=>v.part);
  const result=choice(d.result,['pass','reject'],'质验结论');
  requireThat((result==='reject')===Boolean(issues.length),'check-result','质验结论与问题不一致');
  const check:Checkpoint={
    id:key(d.id,'质验号'),order:order.id,garment,ticket:ticket.id,
    result,issues,staff:ctx.actor.id,at:ctx.at
  };
  store.insert('checks',check,order.id);
  const ready=Array.from({length:quote.quantity},(_,i)=>i+1)
    .every(n=>currentCheck(store,order.id,n)?.result==='pass');
  const updated=store.update('orders',{
    ...order,state:ready?'ready':order.state,readyAt:ready?ctx.at:null,updatedAt:ctx.at
  });
  return {check,state:updated.state};
}
