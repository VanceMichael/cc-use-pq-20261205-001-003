import type {Context, Transaction} from '../model.js';
import type {Ledger} from '../ledger.js';
import {amount, choice, key, object, requireThat, role} from '../input.js';

export function balance(store:Ledger, order:string) {
  const moves=store.list('transactions',order);
  const paid=moves.filter(v=>v.kind==='payment').reduce((n,v)=>n+v.amount,0);
  const refunded=moves.filter(v=>v.kind==='refund').reduce((n,v)=>n+v.amount,0);
  return {paid,refunded,net:paid-refunded,moves};
}

export function collectMoney(store:Ledger,ctx:Context,raw:unknown) {
  role(ctx.actor,'cashier','manager');
  const d=object(raw,['id','order','amount','method','externalRef']);
  const order=store.get('orders',key(d.order,'订单'));
  requireThat(order.location===ctx.actor.location || ctx.actor.role==='manager','location','不能跨门店收费',403);
  requireThat(order.quote && ['accepted','cutting','assembly','fitting','finishing','ready'].includes(order.state),
    'payment-stage','当前订单不能收款');
  const quote=store.get('quotes',order.quote);
  requireThat(quote.state==='accepted','payment-stage','没有已生效的报价');
  const net=balance(store,order.id).net;
  const value=amount(d.amount,'收款分');
  requireThat(net+value<=quote.total,'overpayment','净收款不能超过本次确认价');
  const transaction:Transaction={
    id:key(d.id,'收款编号'),
    order:order.id,
    kind:'payment',
    amount:value,
    method:choice(d.method,['cash','card','transfer'],'收款方式'),
    externalRef:key(d.externalRef,'渠道凭单'),
    against:null,at:ctx.at,by:ctx.actor.id
  };
  requireThat(!store.list('transactions').some(x=>x.method===transaction.method&&x.externalRef===transaction.externalRef),
    'payment-reference','渠道凭单已被记账');
  store.insert('transactions',transaction,order.id);
  return {transaction,net:net+value,remaining:quote.total-net-value,currency:quote.currency};
}

export function refundMoney(store:Ledger,ctx:Context,raw:unknown) {
  role(ctx.actor,'cashier','manager');
  const d=object(raw,['id','order','amount','payment','externalRef']);
  const order=store.get('orders',key(d.order,'订单'));
  requireThat(order.location===ctx.actor.location || ctx.actor.role==='manager','location','不能跨门店退款',403);
  requireThat(order.state==='accepted','refund-stage','当前只可处理未落剪订单的退款');
  const payment=store.get('transactions',key(d.payment,'原收款'));
  requireThat(payment.order===order.id&&payment.kind==='payment','payment-scope','原收款不属于该订单');
  const totals=balance(store,order.id);
  const previously=totals.moves.filter(t=>t.against===payment.id).reduce((n,v)=>n+v.amount,0);
  const value=amount(d.amount,'退款分');
  requireThat(previously+value<=payment.amount,'refund-exceeds','退款超过原凭单剩余金额');
  const transaction:Transaction={
    id:key(d.id,'退款编号'),order:order.id,kind:'refund',amount:value,
    externalRef:key(d.externalRef,'渠道凭单'),method:payment.method,against:payment.id,at:ctx.at,by:ctx.actor.id
  };
  requireThat(!store.list('transactions').some(x=>x.method===transaction.method&&x.externalRef===transaction.externalRef),
    'payment-reference','渠道凭单已被记账');
  store.insert('transactions',transaction,order.id);
  return {transaction,net:totals.net-value};
}
