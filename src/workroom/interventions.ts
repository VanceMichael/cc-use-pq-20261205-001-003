import type {Context, Intervention} from '../model.js';
import type {Ledger} from '../ledger.js';
import {choice, key, object, number, requireThat, role, text} from '../input.js';
import {acceptedQuote, orderFor, quotePieces} from '../orders/commitments.js';

type Phase = Intervention['phases'][number];
type Category = Intervention['category'];

const restrictions: Record<Category,readonly Phase[]>={
  damage:['cut','work','quality','release'],
  'size-dispute':['cut','fitting','quality','release'],
  'work-interruption':['work','quality','release']
};

export function pending(store:Ledger,order:string,garment:number|null,phase:Phase) {
  return store.list('interventions',order).filter(row=>
    row.resolvedAt===null && (garment===null||row.garment===garment) && row.phases.includes(phase));
}

export function requireClear(store:Ledger,order:string,garment:number,phase:Phase) {
  const waiting=pending(store,order,garment,phase);
  requireThat(!waiting.length,'intervention','衣件须先处理例外：'+waiting.map(row=>row.id).join(', '));
}

export function enterIntervention(store:Ledger,ctx:Context,raw:unknown) {
  role(ctx.actor,'fitter','cutter','inspector','stock','manager');
  const d=object(raw,['id','order','garment','category','detail']);
  const order=orderFor(store,ctx,d.order);
  requireThat(!['cancelled','delivered','intake'].includes(order.state),
    'intervention-stage','订单尚未开工或已结案');
  const quote=acceptedQuote(store,order);
  const garment=number(d.garment,'衣件',1,quote.quantity);
  const category=choice(d.category,['damage','size-dispute','work-interruption'],'例外类型');
  const authorized=ctx.actor.role==='manager'||ctx.actor.role==='inspector'||
    (category==='size-dispute'&&ctx.actor.role==='fitter')||
    (category==='damage'&&['cutter','stock'].includes(ctx.actor.role))||
    (category==='work-interruption'&&ctx.actor.role==='cutter');
  requireThat(authorized,'intervention-role','岗位不能登记该类例外',403);
  requireThat(!store.list('interventions',order.id).some(r=>
    r.garment===garment && r.category===category && r.resolvedAt===null),
    'intervention-open','相同例外仍在办理');
  requireThat(['damage','size-dispute'].includes(category)||quotePieces(store,quote).some(p=>
    p.garment===garment&&p.state==='cut'),'intervention-work','未落剪不属于制作中断');
  const row:Intervention={
    id:key(d.id,'例外编号'),
    order:order.id,
    garment,
    category,
    phases:[...restrictions[category]],
    detail:text(d.detail,'现场事实',420),
    openedBy:ctx.actor.id,
    openedAt:ctx.at,
    resolution:null,
    resolvedBy:null,
    resolvedAt:null
  };
  return store.insert('interventions',row,order.id);
}

export function closeIntervention(store:Ledger,ctx:Context,raw:unknown) {
  role(ctx.actor,'manager','inspector');
  const d=object(raw,['id','resolution']);
  const row=store.get('interventions',key(d.id,'例外'));
  const order=orderFor(store,ctx,row.order);
  requireThat(row.resolvedAt===null,'intervention-state','例外已结案');
  requireThat(row.openedBy!==ctx.actor.id,'intervention-independence','须由另一位有资格的人办理解除',403);
  requireThat(!['cancelled','delivered'].includes(order.state),'order-state','订单已结案');
  return store.update('interventions',{
    ...row,resolution:text(d.resolution,'复核说明',420),
    resolvedBy:ctx.actor.id,resolvedAt:ctx.at
  });
}

export function interventionDesk(store:Ledger,order:string,at:number) {
  const rows=store.list('interventions',order);
  const blocked=rows.filter(x=>x.resolvedAt===null);
  const phaseList:Phase[]=['cut','work','fitting','quality','release'];
  const affected=phaseList.map(phase=>({
    phase,
    garments:[...new Set(blocked.filter(r=>r.phases.includes(phase)).map(r=>r.garment))].sort((a,b)=>a-b),
    reasons:blocked.filter(r=>r.phases.includes(phase)).map(r=>r.id)
  })).filter(row=>row.garments.length);
  const oldest=blocked.length ? Math.min(...blocked.map(x=>x.openedAt)) : null;
  return {
    order,
    at,
    affected,
    oldest,
    openFor:oldest===null?0:Math.max(0,at-oldest),
    items:rows.sort((a,b)=>a.openedAt-b.openedAt||a.id.localeCompare(b.id)).map(row=>({
      ...row,
      duration:Math.max(0,(row.resolvedAt??at)-row.openedAt)
    }))
  };
}
