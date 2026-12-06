import type {Ledger} from '../ledger.js';
import type {Order, Quote} from '../model.js';
import {acceptedQuote, quotePieces} from '../orders/commitments.js';
import {balance} from './money.js';
import {collectionView, readinessForRelease} from './collection.js';
import {currentCheck, rounds} from '../workroom/fitting.js';
import {workFor} from '../workroom/cutting.js';
import {pieceCost, usablePiece} from '../stock/intervals.js';
import {pending} from '../workroom/interventions.js';
import {requireThat} from '../input.js';

export function quoteView(store:Ledger, order:Order, at:number) {
  return store.list('quotes',order.id).sort((a,b)=>a.offeredAt-b.offeredAt||a.id.localeCompare(b.id)).map(quote=>{
    const pieces=quotePieces(store,quote);
    const unavailable=pieces.filter(p=>p.state!=='cut'&&p.state!=='expected'&&!usablePiece(store,p));
    return {
      id:quote.id,
      active:order.quote===quote.id,
      state:quote.state==='offered'&&quote.expires<=at?'expired':quote.state,
      offeredAt:quote.offeredAt,
      acceptedAt:quote.acceptedAt,
      expires:quote.expires,
      deadline:quote.deadline,
      profile:quote.profile,
      pattern:quote.pattern,
      quantity:quote.quantity,
      material:quote.material,
      labour:quote.labour,
      total:quote.total,
      deposit:quote.deposit,
      currency:quote.currency,
      pieces:pieces.map(p=>({
        id:p.id,roll:p.roll,part:p.part,garment:p.garment,start:p.start,end:p.end,
        state:p.state,via:p.via,cost:pieceCost(p)
      })),
      unavailable:unavailable.map(p=>p.id)
    };
  });
}

function garmentProgress(store:Ledger, order:Order, quote:Quote, garment:number) {
  const pieces=quotePieces(store,quote).filter(p=>p.garment===garment);
  const tickets=workFor(store,order.id,garment);
  const fittings=rounds(store,order,garment);
  const check=currentCheck(store,order.id,garment);
  const pattern=store.get('patterns',quote.pattern);
  const cut=pieces.filter(p=>p.state==='cut').length;
  return {
    garment,
    plannedPieces:pieces.length,
    cutPieces:cut,
    canCut:cut===0 && pending(store,order.id,garment,'cut').length===0 && pieces.every(p=>p.state==='reserved'&&usablePiece(store,p)),
    awaitingArrival:pieces.filter(p=>p.state==='expected').map(p=>p.id),
    tickets:tickets.map(t=>({id:t.id,assigned:t.assigned,phase:t.phase,state:t.state,parts:t.changes,previous:t.previous})),
    fittings:fittings.map(f=>({id:f.id,slot:f.slot,result:f.outcome,round:f.round,at:f.at})),
    additionalFittings:Math.max(fittings.at(-1)?.outcome==='pass'?0:1,pattern.fittings-fittings.length),
    check:check?{id:check.id,result:check.result,ticket:check.ticket,issues:check.issues}:null
  };
}

export function productionView(store:Ledger, order:Order) {
  const quote=acceptedQuote(store,order);
  const items=Array.from({length:quote.quantity},(_,i)=>garmentProgress(store,order,quote,i+1));
  const appointments=store.list('appointments',order.id);
  const deposit=balance(store,order.id).net>=quote.deposit;
  return {
    order:order.id,
    state:order.state,
    due:order.promisedAt,
    pattern:quote.pattern,
    originalProfile:quote.profile,
    garments:items,
    awaitingCut:items.filter(r=>r.canCut && deposit).map(r=>r.garment),
    unfinishedTickets:items.flatMap(g=>g.tickets.filter(t=>t.state!=='done').map(t=>t.id)),
    openFittings:appointments.filter(r=>r.type==='fitting'&&['booked','checked-in'].includes(r.state)),
    canRelease:readinessForRelease(store,order).ready,
    latestInspection:store.list('checks',order.id).sort((a,b)=>b.at-a.at)[0]?.id??null
  };
}

export function customerView(store:Ledger, order:Order) {
  const quotes=store.list('quotes',order.id).filter(q=>q.id===order.quote);
  const quote=quotes[0];
  const values=balance(store,order.id);
  const slots=store.list('appointments',order.id).map(x=>({
    id:x.id,type:x.type,starts:x.starts,ends:x.ends,status:x.state,completedAt:x.completedAt
  }));
  return {
    order:order.id,
    state:order.state,
    appointment:slots,
    promisedAt:order.promisedAt,
    price:quote ? {currency:quote.currency,quoted:quote.total,paid:values.net,due:quote.total-values.net} : null,
    collection:collectionView(store,order).receipts
  };
}

export function dueDesk(store:Ledger,location:string,current:number,until:number) {
  requireThat(current<=until&&until-current<=30*86400,'desk-range','营业清单至多看未来三十天',400);
  const orders=store.list('orders',location).filter(order=>
    order.promisedAt!==null && order.promisedAt<=until && !['delivered','cancelled'].includes(order.state));
  const items=orders.map(order=>{
    const gate=readinessForRelease(store,order);
    const slots=store.list('appointments',order.id).filter(s=>s.state==='booked'||s.state==='checked-in');
    return {
      id:order.id,
      state:order.state,
      promisedAt:order.promisedAt!,
      overdue:order.promisedAt!<current,
      qualified:gate.ready,
      outstanding:gate.errors,
      amountDue:gate.remaining,
      nextVisit:slots.sort((a,b)=>a.starts-b.starts)[0]?.id??null
    };
  }).sort((a,b)=>a.promisedAt-b.promisedAt||a.id.localeCompare(b.id));
  return {
    location,
    through:until,
    counts:{
      late:items.filter(v=>v.overdue).length,
      ready:items.filter(v=>v.qualified).length,
      balance:items.filter(v=>v.outstanding.includes('balance')).length,
      inspection:items.filter(v=>v.outstanding.includes('inspection')).length
    },
    items
  };
}

export function turnover(store:Ledger,location:string,from:number,until:number) {
  requireThat(from<until&&until-from<=31*86400,'turnover-range','营业核对区间须非空且不超过 31 天',400);
  const lines=new Map<string,{currency:string;received:number;refunded:number;handedOff:number;
    openingBalance:number;closingBalance:number}>();
  for (const order of store.list('orders',location)) {
    const receipts=store.list('transactions',order.id);
    const quote=order.quote?store.get('quotes',order.quote):null;
    if (!quote) continue;
    const row=lines.get(quote.currency)??{
      currency:quote.currency,received:0,refunded:0,handedOff:0,openingBalance:0,closingBalance:0
    };
    lines.set(quote.currency,row);
    const signed=(m:typeof receipts[number]) => m.kind==='payment'?m.amount:-m.amount;
    const during=receipts.filter(r=>r.at>=from&&r.at<until);
    row.received+=during.filter(r=>r.kind==='payment').reduce((a,r)=>a+r.amount,0);
    row.refunded+=during.filter(r=>r.kind==='refund').reduce((a,r)=>a+r.amount,0);
    const handoffs=store.list('releases',order.id);
    row.handedOff+=handoffs.filter(r=>r.at>=from&&r.at<until).reduce((a,r)=>a+r.pieces,0);
    const receivable=(asOf:number)=>{
      if (quote.acceptedAt===null||quote.acceptedAt>=asOf||order.state==='cancelled'&&order.updatedAt<asOf) return 0;
      return quote.total-receipts.filter(r=>r.at<asOf).reduce((n,r)=>n+signed(r),0);
    };
    row.openingBalance+=receivable(from);
    row.closingBalance+=receivable(until);
  }
  return {location,from,until,items:[...lines.values()].sort((a,b)=>a.currency.localeCompare(b.currency))};
}

export function workroomLoad(store:Ledger,location:string,at:number,through:number) {
  requireThat(through>=at&&through-at<=14*86400,'workroom-range','制作清单可查看未来两周',400);
  const orders=store.list('orders',location).filter(o=>
    o.promisedAt!==null&&o.promisedAt<=through&&
    ['cutting','assembly','fitting','finishing'].includes(o.state));
  const tickets=orders.flatMap(order=>store.list('tickets',order.id)
    .filter(t=>t.state!=='done')
    .map(ticket=>{
      const dependency=ticket.previous?store.get('tickets',ticket.previous):null;
      const blocks=pending(store,order.id,ticket.garment,'work');
      const program=acceptedQuote(store,order);
      const waitSeconds=Math.max(0,at-ticket.issuedAt);
      const runningSeconds=ticket.startedAt===null?0:Math.max(0,at-ticket.startedAt);
      return {
        id:ticket.id,
        order:order.id,
        assigned:ticket.assigned,
        garment:ticket.garment,
        phase:ticket.phase,
        state:ticket.state,
        deadline:program.deadline,
        waitSeconds,
        runningSeconds,
        predecessor:dependency?.state==='done'?null:dependency?.id??null,
        blockers:blocks.map(b=>b.id),
        actionable:ticket.state==='waiting'&&(!dependency||dependency.state==='done')&&blocks.length===0
      };
    }));
  tickets.sort((a,b)=>a.deadline-b.deadline||a.order.localeCompare(b.order)||a.id.localeCompare(b.id));
  const missing=orders.flatMap(order=>{
    const quote=acceptedQuote(store,order);
    return Array.from({length:quote.quantity},(_,i)=>i+1).filter(garment=>
      !workFor(store,order.id,garment).length).map(garment=>{
      const pieces=quotePieces(store,quote).filter(p=>p.garment===garment);
      const depositMissing=balance(store,order.id).net<quote.deposit;
      const available=pieces.filter(p=>p.state==='reserved'&&usablePiece(store,p));
      const interventions=pending(store,order.id,garment,'cut');
      return {
        order:order.id,
        garment,
        deadline:quote.deadline,
        depositMissing,
        materials:pieces.length-available.length,
        restrictions:interventions.map(row=>row.id),
        ready:!depositMissing&&available.length===pieces.length&&interventions.length===0
      };
    });
  });
  return {
    location,at,through,tickets,missing,
    summary:{
      ready:missing.filter(row=>row.ready).length,
      blocked:missing.filter(row=>!row.ready).length,
      waiting:tickets.filter(row=>row.actionable).length,
      started:tickets.filter(row=>row.state==='started').length
    }
  };
}
