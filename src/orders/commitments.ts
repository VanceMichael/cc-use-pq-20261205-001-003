import type {Context, Order, Piece, Quote} from '../model.js';
import type {Ledger} from '../ledger.js';
import {atLocation, choice, key, number, object, requireThat, role, text, time} from '../input.js';
import {pieceCost, usablePiece} from '../stock/intervals.js';
import {allocateAt} from '../stock/transfer.js';
import {deriveNeeds, readProfile} from './specification.js';
import {balance} from '../handoff/money.js';

export function orderFor(store:Ledger, ctx:Context, raw:unknown) {
  const row=store.get('orders',key(raw,'订单'));
  atLocation(ctx.actor,row.location);
  return row;
}

export function acceptedQuote(store:Ledger, order: Order) {
  requireThat(order.quote,'quote','订单尚无确认报价');
  const quote=store.get('quotes',order.quote);
  requireThat(quote.state==='accepted','quote-state','订单当前报价尚未确认');
  return quote;
}

export function openOrder(store:Ledger, ctx:Context, raw:unknown) {
  role(ctx.actor,'desk','manager');
  const d=object(raw,['id','customer','location','channel']);
  const location=key(d.location,'门店');
  atLocation(ctx.actor,location);
  const order:Order={
    id:key(d.id,'新订单'),
    customer:key(d.customer,'顾客'),
    location,
    channel:choice(d.channel,['counter','local-courier'],'交付方式'),
    state:'intake',
    quote:null,
    profile:null,
    promisedAt:null,
    createdAt:ctx.at,
    updatedAt:ctx.at,
    readyAt:null,
    deliveredAt:null
  };
  return store.insert('orders',order,location);
}

export function quotePieces(store:Ledger, quote:Quote): Piece[] {
  return quote.pieces.map(id=>store.get('pieces',id));
}

export function offer(store:Ledger, ctx:Context, raw:unknown) {
  role(ctx.actor,'desk','manager');
  const d=object(raw,['id','order','profile','pattern','quantity','expires','deadline']);
  const order=orderFor(store,ctx,d.order);
  requireThat(order.state==='intake','order-state','已进制作的订单不能另立报价');
  const pattern=store.get('patterns',key(d.pattern,'采用版型'));
  requireThat(!pattern.retired,'pattern-state','停用版型不能生成新报价');
  const profile=readProfile(store,key(d.profile,'采用量体'),order.customer);
  const quantity=number(d.quantity,'制作件数',1,pattern.maxGarments);
  const expires=time(d.expires,'保留报价截止');
  const deadline=time(d.deadline,'约定送达时间');
  requireThat(expires>ctx.at && expires<=ctx.at+7*86400,'expiry','报价须在一周内留料',400);
  requireThat(deadline>=expires+pattern.buildMinutes*60,'deadline','交付时间不足以完成制作',400);
  const id=key(d.id,'报价');
  const prior=order.quote ? store.get('quotes',order.quote) : null;
  if (prior) {
    requireThat(prior.state==='offered'||prior.state==='expired','quote-state','已有不可取代的报价');
  }
  const needs=deriveNeeds(profile,pattern);
  const pieces=allocateAt(store,id,quantity,needs,order.location,ctx.at,prior?.id);
  const material=pieces.reduce((n,p)=>n+pieceCost(p),0);
  const labour=quantity*pattern.labour;
  const total=material+labour;
  const deposit=Math.ceil(total*pattern.depositBps/10000);
  requireThat(total>0 && total<=100000000,'price','报价超出可结算范围',422);
  const quote:Quote={
    id,order:order.id,profile:profile.id,pattern:pattern.id,quantity,deadline,expires,
    location:order.location,needs,pieces:pieces.map(x=>x.id),material,labour,total,deposit,
    currency:pattern.currency,state:'offered',offeredAt:ctx.at,acceptedAt:null
  };
  if (prior?.state==='offered') releaseQuote(store,prior,'superseded');
  store.insert('quotes',quote,order.id);
  for (const row of pieces) store.insert('pieces',row,row.roll);
  store.update('orders',{...order,quote:quote.id,profile:profile.id,updatedAt:ctx.at});
  return {quote,pieces};
}

function releaseQuote(store:Ledger, quote:Quote, next:'expired'|'superseded') {
  for (const piece of quotePieces(store,quote)) {
    if (piece.state==='held') store.update('pieces',{...piece,state:'released'});
  }
  return store.update('quotes',{...quote,state:next});
}

export function expireQuotes(store:Ledger, ctx:Context, raw:unknown) {
  role(ctx.actor,'stock','manager');
  const d=object(raw,['location']);
  const location=key(d.location,'门店');
  atLocation(ctx.actor,location);
  const expired=store.list('quotes').filter(q=>q.location===location && q.state==='offered' && q.expires<=ctx.at);
  for (const q of expired) releaseQuote(store,q,'expired');
  return {location,expired:expired.map(q=>q.id)};
}

export function acceptOffer(store:Ledger, ctx:Context, raw:unknown) {
  role(ctx.actor,'desk','manager');
  const d=object(raw,['order','quote']);
  const order=orderFor(store,ctx,d.order);
  const quote=store.get('quotes',key(d.quote,'确认报价'));
  requireThat(order.state==='intake' && order.quote===quote.id && quote.order===order.id &&
    quote.state==='offered' && quote.expires>ctx.at,'quote-inactive','不能确认已失效或非当前报价');
  const pieces=quotePieces(store,quote);
  // Cloth that has not arrived may still be promised: the quote names it as
  // expected. Only the arrival receipt makes it cuttable, and until then the
  // carrying transfer stays visible to both shops.
  requireThat(pieces.every(p=>p.state==='expected'||(p.state==='held'&&usablePiece(store,p))),
    'quote-stock','有留料已不能使用，须重新报价');
  for (const p of pieces) {
    store.update('pieces',{...p,state:p.state==='expected'?'expected':'reserved'});
  }
  store.update('quotes',{...quote,state:'accepted',acceptedAt:ctx.at});
  return store.update('orders',{
    ...order,state:'accepted',quote:quote.id,profile:quote.profile,promisedAt:quote.deadline,updatedAt:ctx.at
  });
}

export function cancelOrder(store:Ledger, ctx:Context, raw:unknown) {
  role(ctx.actor,'desk','manager');
  const d=object(raw,['order','reason']);
  const order=orderFor(store,ctx,d.order);
  requireThat(['intake','accepted'].includes(order.state),'cancellation','已落剪订单需要另行处理');
  const totals=balance(store,order.id);
  requireThat(totals.net===0,'refund-outstanding','已收款须先按原收款逐条退款');
  requireThat(!store.list('appointments',order.id).some(r=>r.state==='checked-in'),
    'customer-present','已到店的预约须先办结');
  for (const a of store.list('appointments',order.id)) {
    if (a.state==='booked') store.update('appointments',{...a,state:'cancelled',revision:a.revision+1,reason:'订单取消'});
  }
  if (order.quote) {
    const quote=store.get('quotes',order.quote);
    for (const p of quotePieces(store,quote)) {
      if (p.state==='held'||p.state==='reserved') store.update('pieces',{...p,state:'released'});
    }
    store.update('quotes',{...quote,state:'superseded'});
  }
  const reason=text(d.reason,'取消依据');
  return {order:store.update('orders',{...order,state:'cancelled',updatedAt:ctx.at}),reason};
}
