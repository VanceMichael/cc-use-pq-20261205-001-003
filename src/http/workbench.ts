import type {Actor, Context, Order} from '../model.js';
import {roles} from '../model.js';
import {atLocation, choice, Fault, key, list, number, object, requireThat, role, time, unique} from '../input.js';
import {Ledger, readCommand} from '../ledger.js';
import {acceptOffer, cancelOrder, expireQuotes, offer, openOrder} from '../orders/commitments.js';
import {patternHistory, profileHistory, registerPattern, retirePattern, saveMeasurement} from '../orders/specification.js';
import {noteDefect, registerRoll, retireRoll, setRollHold} from '../stock/intervals.js';
import {utilisation} from '../calendar/workload.js';
import {book, checkIn, closeSlot, registerBay, shift, slots, suspendBay} from '../calendar/booking.js';
import {cut, finishTicket, reassignTicket, startTicket} from '../workroom/cutting.js';
import {issueFinish, recordCheck, recordFitting} from '../workroom/fitting.js';
import {collectMoney, refundMoney} from '../handoff/money.js';
import {collectionView, openBalance, releaseOrder} from '../handoff/collection.js';
import {enterIntervention, closeIntervention, interventionDesk} from '../workroom/interventions.js';
import {batchClothAssessment, clothExposure} from '../stock/provenance.js';
import {cancelTransfer, dispatchTransfer, receiveTransfer, requestTransfer, stockView, transfersView} from '../stock/transfer.js';
import {customerView, dueDesk, productionView, quoteView, turnover, workroomLoad} from '../handoff/reports.js';

export function directory(raw:unknown): Map<string,Actor> {
  return new Map(unique(list(raw,1,50,v=>{
    const row=object(v,['id','location','role']);
    return {
      id:key(row.id,'人员'),
      location:key(row.location,'门店'),
      role:choice(row.role,roles,'岗位')
    };
  }),x=>x.id).map(row=>[row.id,row]));
}

export class Workbench {
  constructor(readonly ledger:Ledger,readonly staff:ReadonlyMap<string,Actor>) {}

  perform(actor: Actor, raw:unknown, at:number) {
    return this.ledger.execute(actor,readCommand(raw),at,(ctx,action,body)=>
      this.decide(ctx,action,body));
  }

  private decide(ctx:Context,action:string,raw:unknown): {subject:string;result:unknown;audit?:unknown} {
    const db=this.ledger;
    switch (action) {
      case 'measure': {
        const r=saveMeasurement(db,ctx,raw);
        return {subject:r.customer,result:r,audit:{profile:r.id,previous:r.previous}};
      }
      case 'pattern-add': {
        const r=registerPattern(db,ctx,raw);
        return {subject:r.family,result:r,audit:{pattern:r.id,revision:r.revision}};
      }
      case 'pattern-retire': {
        const r=retirePattern(db,ctx,raw);
        return {subject:r.pattern.family,result:r,audit:{pattern:r.pattern.id,reason:r.reason}};
      }
      case 'roll-add': {
        const r=registerRoll(db,ctx,raw);
        return {subject:r.id,result:r,audit:{location:r.location,length:r.length}};
      }
      case 'roll-defect': {
        const r=noteDefect(db,ctx,raw);
        return {subject:r.roll.id,result:r,audit:{affected:r.affected}};
      }
      case 'roll-hold': {
        const r=setRollHold(db,ctx,raw);
        return {subject:r.roll.id,result:r,audit:{state:r.roll.state,reason:r.reason}};
      }
      case 'roll-retire': {
        const r=retireRoll(db,ctx,raw);
        return {subject:r.roll.id,result:r,audit:{reason:r.reason}};
      }
      case 'transfer-request': {
        const r=requestTransfer(db,ctx,raw);
        return {subject:r.transfer.id,result:r,audit:{roll:r.transfer.roll,from:r.transfer.from,
          to:r.transfer.to,segments:r.segments}};
      }
      case 'transfer-dispatch': {
        const r=dispatchTransfer(db,ctx,raw);
        return {subject:r.id,result:r,audit:{roll:r.roll,to:r.to,state:r.state}};
      }
      case 'transfer-cancel': {
        const r=cancelTransfer(db,ctx,raw);
        return {subject:r.transfer.id,result:r,audit:{released:r.released,reason:r.reason}};
      }
      case 'transfer-receive': {
        const r=receiveTransfer(db,ctx,raw);
        return {subject:r.transfer.id,result:r,audit:{state:r.state,roll:r.transfer.roll,
          received:r.received,refused:r.refused}};
      }
      case 'order-open': {
        const r=openOrder(db,ctx,raw);
        return {subject:r.id,result:r,audit:{location:r.location,channel:r.channel}};
      }
      case 'quote-offer': {
        const r=offer(db,ctx,raw);
        return {subject:r.quote.order,result:r,audit:{quote:r.quote.id,total:r.quote.total,expires:r.quote.expires}};
      }
      case 'quote-expire': {
        const r=expireQuotes(db,ctx,raw);
        return {subject:r.location,result:r,audit:{quotes:r.expired}};
      }
      case 'quote-accept': {
        const r=acceptOffer(db,ctx,raw);
        return {subject:r.id,result:r,audit:{quote:r.quote,promisedAt:r.promisedAt}};
      }
      case 'order-cancel': {
        const r=cancelOrder(db,ctx,raw);
        return {subject:r.order.id,result:r,audit:{reason:r.reason}};
      }
      case 'room-add': {
        const r=registerBay(db,ctx,raw);
        return {subject:r.id,result:r,audit:{supported:r.supported,location:r.location}};
      }
      case 'room-suspend': {
        const r=suspendBay(db,ctx,raw);
        return {subject:r.bay.id,result:r,audit:{pause:r.bay.paused,affected:r.affected,reason:r.reason}};
      }
      case 'shift-add': {
        const r=shift(db,ctx,raw,this.staff);
        return {subject:r.person,result:r,audit:{shift:r.id,from:r.starts,to:r.ends}};
      }
      case 'visit-book': {
        const r=book(db,ctx,raw);
        return {subject:r.order,result:r,audit:{visit:r.id,type:r.type,revision:r.revision}};
      }
      case 'visit-arrive': {
        const r=checkIn(db,ctx,raw);
        return {subject:r.order,result:r,audit:{visit:r.id,arrivedAt:r.arrivedAt}};
      }
      case 'visit-close': {
        const r=closeSlot(db,ctx,raw);
        return {subject:r.order,result:r,audit:{visit:r.id,state:r.state,reason:r.reason}};
      }
      case 'cut': {
        const r=cut(db,ctx,raw,this.staff);
        return {subject:r.ticket.order,result:r,audit:{garment:r.ticket.garment,ticket:r.ticket.id,cut:r.cut}};
      }
      case 'ticket-start': {
        const r=startTicket(db,ctx,raw);
        return {subject:r.order,result:r,audit:{ticket:r.id,phase:r.phase}};
      }
      case 'ticket-done': {
        const r=finishTicket(db,ctx,raw);
        return {subject:r.order,result:r,audit:{ticket:r.id,phase:r.phase}};
      }
      case 'ticket-reassign': {
        const r=reassignTicket(db,ctx,raw,this.staff);
        return {subject:r.ticket.order,result:r,audit:{ticket:r.ticket.id,previous:r.replaced,
          assigned:r.ticket.assigned,reason:r.reason}};
      }
      case 'fitting': {
        const r=recordFitting(db,ctx,raw,this.staff);
        return {subject:r.fitting.order,result:r,audit:{fitting:r.fitting.id,garment:r.fitting.garment,
          profile:r.fitting.profile,round:r.fitting.round,outcome:r.fitting.outcome}};
      }
      case 'finish-issue': {
        const r=issueFinish(db,ctx,raw,this.staff);
        return {subject:r.order,result:r,audit:{ticket:r.id,garment:r.garment,parts:r.changes}};
      }
      case 'inspection': {
        const r=recordCheck(db,ctx,raw);
        return {subject:r.check.order,result:r,audit:{inspection:r.check.id,result:r.check.result,state:r.state}};
      }
      case 'intervention-open': {
        const r=enterIntervention(db,ctx,raw);
        return {subject:r.order,result:r,audit:{id:r.id,garment:r.garment,category:r.category,phases:r.phases}};
      }
      case 'intervention-close': {
        const r=closeIntervention(db,ctx,raw);
        return {subject:r.order,result:r,audit:{id:r.id,resolution:r.resolution}};
      }
      case 'payment': {
        const r=collectMoney(db,ctx,raw);
        return {subject:r.transaction.order,result:r,audit:{payment:r.transaction.id,amount:r.transaction.amount}};
      }
      case 'refund': {
        const r=refundMoney(db,ctx,raw);
        return {subject:r.transaction.order,result:r,audit:{refund:r.transaction.id,amount:r.transaction.amount,
          against:r.transaction.against}};
      }
      case 'release': {
        const r=releaseOrder(db,ctx,raw);
        return {subject:r.order.id,result:r,audit:{receipt:r.receipt.id,channel:r.receipt.channel,pieces:r.receipt.pieces}};
      }
      default:
        throw new Fault('unknown-action','操作未登记',404);
    }
  }

  order(actor:Actor,id:string) {
    const row=this.ledger.get('orders',key(id,'订单'));
    atLocation(actor,row.location);
    return row;
  }

  private orderRead(actor:Actor, order:Order, view:string, query:URLSearchParams, now:number) {
    switch (view) {
      case 'summary':
        role(actor,'desk','manager','cashier');
        return customerView(this.ledger,order);
      case 'quotes':
        role(actor,'desk','manager','stock','cashier','cutter');
        return quoteView(this.ledger,order,now);
      case 'production':
        role(actor,'manager','cutter','inspector','fitter','desk');
        return productionView(this.ledger,order);
      case 'interventions':
        role(actor,'manager','cutter','inspector','fitter','desk');
        return interventionDesk(this.ledger,order.id,now);
      case 'cloth':
        role(actor,'manager','cutter','inspector','stock','desk');
        return clothExposure(this.ledger,order,now);
      case 'collection':
        role(actor,'manager','desk','cashier');
        return collectionView(this.ledger,order);
      case 'money':
        role(actor,'manager','cashier');
        return openBalance(this.ledger,order);
      case 'slots':
        role(actor,'manager','desk','fitter');
        return slots(this.ledger,order,now,{
          type:query.get('type'),
          from:numeric(query,'from'),
          until:numeric(query,'until'),
          length:numeric(query,'length'),
          accessible:query.get('accessible')==='1'
        });
      case 'history':
        role(actor,'manager','desk');
        return this.ledger.history(order.id,numeric(query,'after',0),
          number(numeric(query,'limit',30),'页大小',1,150));
      default:
        throw new Fault('unknown-view','工作台视图未登记',404);
    }
  }

  get(actor:Actor, path:string[], query:URLSearchParams, at:number) {
    return this.ledger.snapshot(()=>{
      const now=Math.max(at,this.ledger.clock().clock);
      if (path[0]==='orders'&&path.length===3) {
        return this.orderRead(actor,this.order(actor,path[1]),path[2],query,now);
      }
      if (path[0]==='patterns'&&path.length===2) {
        return patternHistory(this.ledger,key(path[1],'版型系列'));
      }
      if (path[0]==='measurements'&&path.length===2) {
        role(actor,'manager','fitter');
        const customer=key(path[1],'顾客');
        requireThat(actor.role==='manager'||this.ledger.list('orders',actor.location).some(o=>o.customer===customer),
          'profile-location','当前门店没有此顾客的订单',403);
        return profileHistory(this.ledger,customer);
      }
      if (path.length===2) {
        const location=key(path[1],'门店');
        atLocation(actor,location);
        if (path[0]==='stock') {
          role(actor,'stock','manager','cutter','desk');
          return stockView(this.ledger,location,now);
        }
        if (path[0]==='transfers') {
          role(actor,'stock','manager','desk','cutter');
          return transfersView(this.ledger,location,now,query.get('roll')===null?undefined:key(query.get('roll'),'卷号'));
        }
        if (path[0]==='cloth-lots') {
          role(actor,'stock','manager','inspector');
          return batchClothAssessment(this.ledger,location,key(query.get('shade'),'色批'),now);
        }
        if (path[0]==='desk') {
          role(actor,'desk','manager');
          return dueDesk(this.ledger,location,now,time(numeric(query,'until',now),'截止时间'));
        }
        if (path[0]==='workroom') {
          role(actor,'manager','cutter','inspector');
          return workroomLoad(this.ledger,location,now,time(numeric(query,'until',now),'计划截止'));
        }
        if (path[0]==='utilisation') {
          role(actor,'manager','desk');
          return utilisation(this.ledger,location,time(numeric(query,'from'),'开始'),time(numeric(query,'until'),'结束'),now);
        }
        if (path[0]==='turnover') {
          role(actor,'manager','cashier');
          return turnover(this.ledger,location,time(numeric(query,'from'),'开始'),time(numeric(query,'until'),'结束'));
        }
      }
      throw new Fault('unknown-view','工作台视图未登记',404);
    });
  }
}

function numeric(query:URLSearchParams,name:string,otherwise?:number) {
  const raw=query.get(name);
  if (raw===null && otherwise!==undefined) return otherwise;
  requireThat(raw && /^\d+$/.test(raw),'query-number','查询字段应为整数：'+name,400);
  return number(Number(raw),name,0,Number.MAX_SAFE_INTEGER);
}
