import type {Context, Order, Release} from '../model.js';
import type {Ledger} from '../ledger.js';
import {choice, key, number, object, requireThat, role, text} from '../input.js';
import {acceptedQuote, orderFor} from '../orders/commitments.js';
import {balance} from './money.js';
import {pending} from '../workroom/interventions.js';
import {currentCheck} from '../workroom/fitting.js';

export function readinessForRelease(store:Ledger, order:Order) {
  if (!order.quote) return {ready:false,errors:['quote'],remaining:null,garments:0};
  const quote=store.get('quotes',order.quote);
  const available=Array.from({length:quote.quantity},(_,i)=>i+1)
    .filter(n=>currentCheck(store,order.id,n)?.result==='pass');
  const remaining=Math.max(0,quote.total-balance(store,order.id).net);
  const errors:string[]=[];
  if (quote.state!=='accepted') errors.push('quote');
  if (remaining!==0) errors.push('balance');
  if (order.state!=='ready') errors.push('state');
  if (available.length!==quote.quantity) errors.push('inspection');
  if (pending(store,order.id,null,'release').length) errors.push('intervention');
  return {ready:!errors.length,errors,remaining,garments:available.length};
}

export function releaseOrder(store:Ledger, ctx:Context, raw:unknown) {
  role(ctx.actor,'desk','manager');
  const d=object(raw,['id','order','channel','collector','quantity'],['appointment']);
  const order=orderFor(store,ctx,d.order);
  const channel=choice(d.channel,['counter','local-courier'],'交付方式');
  requireThat(channel===order.channel,'release-channel','交付方式与订单不同');
  const gate=readinessForRelease(store,order);
  requireThat(gate.ready,'release-gate','尚不能交付：'+gate.errors.join(', '));
  const quantity=number(d.quantity,'实交件数',1,5);
  requireThat(quantity===gate.garments,'release-quantity','当前须核对订单全部衣件');
  let appointment:string|null=null;
  if (channel==='counter') {
    appointment=key(d.appointment,'取衣预约');
    const slot=store.get('appointments',appointment);
    requireThat(slot.order===order.id && slot.type==='collection'&&slot.state==='checked-in',
      'collection-visit','须本人办理本订单取衣到店');
    requireThat(ctx.actor.id===slot.person || ctx.actor.role==='manager','collection-staff','由接待取衣人员办理',403);
    store.update('appointments',{...slot,state:'finished',completedAt:ctx.at,revision:slot.revision+1,
      reason:'取衣签收'});
  } else {
    requireThat(d.appointment===undefined,'courier-visit','配送交接不使用到店预约');
  }
  const receipt:Release={
    id:key(d.id,'交付凭单'),order:order.id,channel,collector:text(d.collector,'领取人或交接凭单'),
    appointment,pieces:quantity,at:ctx.at,by:ctx.actor.id
  };
  store.insert('releases',receipt,order.id);
  const complete=store.update('orders',{...order,state:'delivered',deliveredAt:ctx.at,updatedAt:ctx.at});
  return {receipt,order:complete,promisedAt:order.promisedAt,
    delay:order.promisedAt===null?null:Math.max(0,ctx.at-order.promisedAt)};
}

export function collectionView(store:Ledger, order:Order) {
  const quote=order.quote?store.get('quotes',order.quote):null;
  const appointments=store.list('appointments',order.id).filter(x=>x.type==='collection');
  const receipts=store.list('releases',order.id);
  return {
    order:order.id,
    state:order.state,
    channel:order.channel,
    quantity:quote?.quantity??null,
    readyAt:order.readyAt,
    promisedAt:order.promisedAt,
    deliveredAt:order.deliveredAt,
    gate:readinessForRelease(store,order),
    appointments:appointments.map(slot=>({
      id:slot.id,
      state:slot.state,
      revision:slot.revision,
      starts:slot.starts,
      ends:slot.ends,
      arrivedAt:slot.arrivedAt
    })),
    receipts:receipts.map(r=>({id:r.id,at:r.at,pieces:r.pieces,channel:r.channel}))
  };
}

export function openBalance(store:Ledger,order:Order) {
  const quote=acceptedQuote(store,order);
  const sums=balance(store,order.id);
  return {
    order:order.id,
    currency:quote.currency,
    total:quote.total,
    deposit:quote.deposit,
    depositRemaining:Math.max(0,quote.deposit-sums.net),
    balance:quote.total-sums.net,
    ...sums
  };
}
