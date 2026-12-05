import type {Actor, Appointment, Bay, Context, Order, Shift, SlotType} from '../model.js';
import {activities} from '../model.js';
import type {Ledger} from '../ledger.js';
import {atLocation, boolean, choice, key, list, number, object, overlap, requireThat, role, text, time, unique} from '../input.js';
import {acceptedQuote, orderFor} from '../orders/commitments.js';

export function registerBay(store:Ledger, ctx:Context, raw:unknown) {
  role(ctx.actor,'manager');
  const d=object(raw,['id','location','supported','opens','closes','minMinutes','maxMinutes','accessible']);
  const opens=time(d.opens,'试身间开放');
  const closes=time(d.closes,'试身间关闭');
  requireThat(opens<closes,'calendar','试身间开放区间为空',400);
  const minMinutes=number(d.minMinutes,'最短预约分钟',5,180);
  const bay:Bay={
    id:key(d.id,'试身间'),
    location:key(d.location,'门店'),
    supported:unique(list(d.supported,1,3,v=>choice(v,activities,'用途')),v=>v),
    opens,closes,minMinutes,
    maxMinutes:number(d.maxMinutes,'最长预约分钟',minMinutes,240),
    accessible:boolean(d.accessible,'无障碍'),
    paused:false
  };
  return store.insert('bays',bay,bay.location);
}

export function shift(store:Ledger, ctx:Context, raw:unknown, staff:ReadonlyMap<string,Actor>) {
  role(ctx.actor,'manager');
  const d=object(raw,['id','person','location','starts','ends','can']);
  const location=key(d.location,'班次门店');
  const person=key(d.person,'人员');
  const worker=staff.get(person);
  requireThat(worker && worker.location===location,'staff-location','员工未登记至门店',400);
  const starts=time(d.starts,'上班');
  const ends=time(d.ends,'下班');
  requireThat(ends>starts && ends-starts<=86400,'shift-window','班次应在一日内',400);
  const eligible: SlotType[]=worker.role==='fitter'?['measure','fitting']:
    worker.role==='desk'?['collection']:[];
  const can=unique(list(d.can,1,3,v=>choice(v,eligible,'可办理业务')),v=>v);
  requireThat(!store.list('shifts',person).some(x=>overlap(starts,ends,x.starts,x.ends)),
    'shift-overlap','该员工已有相交班次');
  const row:Shift={id:key(d.id,'班次'),person,location,starts,ends,can};
  return store.insert('shifts',row,person);
}

function active(row: Appointment) {
  return row.state==='booked'||row.state==='checked-in';
}

function transitionAllowed(order:Order,type:SlotType) {
  if (type==='measure') return order.state==='intake';
  if (type==='collection') return order.state==='ready';
  return ['assembly','fitting'].includes(order.state);
}

function scheduleProblems(store:Ledger, order:Order, at:number, choice:Pick<Appointment,
  'id'|'bay'|'person'|'starts'|'ends'|'type'|'accessible'>) {
  const {bay,person,starts,ends,type,accessible}=choice;
  const space=store.find('bays',bay);
  const problems:string[]=[];
  if (!transitionAllowed(order,type)) problems.push('stage');
  if (starts<at || ends<=starts) problems.push('time');
  if (!space || space.location!==order.location || !space.supported.includes(type)) {
    problems.push('bay');
  } else {
    if (space.paused) problems.push('bay-paused');
    if (accessible && !space.accessible) problems.push('access');
    if (starts<space.opens || ends>space.closes) problems.push('outside-opening');
    const length=(ends-starts)/60;
    if (length<space.minMinutes || length>space.maxMinutes) problems.push('length');
  }
  if (!store.list('shifts',person).some(r=>r.location===order.location&&r.can.includes(type)&&r.starts<=starts&&r.ends>=ends)) {
    problems.push('shift');
  }
  if (type!=='measure' && order.quote) {
    const pattern=store.get('patterns',acceptedQuote(store,order).pattern);
    const minimum=type==='collection'?pattern.collectionMinutes:pattern.preparationMinutes;
    if (ends-starts<minimum*60) problems.push('pattern-duration');
    if (order.promisedAt!==null&&ends>order.promisedAt) problems.push('promise');
  }
  for (const appointment of store.list('appointments')) {
    if (!active(appointment) || appointment.id===choice.id) continue;
    if (appointment.order===order.id && appointment.type===type) {
      problems.push('order-slot');
    }
    const blockedThrough=appointment.state==='checked-in' ? 4102444801 : appointment.ends;
    if (!overlap(starts,ends,appointment.starts,blockedThrough)) continue;
    if (appointment.bay===bay) problems.push('bay-conflict');
    if (appointment.person===person) problems.push('person-conflict');
  }
  return [...new Set(problems)];
}

export function book(store:Ledger, ctx:Context, raw:unknown) {
  role(ctx.actor,'desk','fitter','manager');
  const d=object(raw,['id','order','type','bay','person','starts','ends','accessible'],['revision']);
  const order=orderFor(store,ctx,d.order);
  const id=key(d.id,'预约');
  const prior=store.find('appointments',id);
  const draft:Appointment={
    id,order:order.id,
    type:choice(d.type,activities,'用途'),
    bay:key(d.bay,'试身间'),
    person:key(d.person,'值班'),
    starts:time(d.starts,'起始'),
    ends:time(d.ends,'结束'),
    accessible:boolean(d.accessible,'无障碍需求'),
    revision:(prior?.revision??0)+1,
    state:'booked',
    arrivedAt:null,
    completedAt:null,
    reason:null
  };
  if (prior) {
    requireThat(prior.order===order.id&&prior.type===draft.type&&prior.state==='booked'&&
      prior.revision===d.revision,'appointment-stale','预约已变动或已经实际开始');
  } else {
    requireThat(d.revision===undefined,'appointment-version','新预约没有旧修订',400);
  }
  const issues=scheduleProblems(store,order,ctx.at,draft);
  requireThat(!issues.length,'appointment-invalid','时段不可用：'+issues.join(', '));
  return prior ? store.update('appointments',draft) : store.insert('appointments',draft,order.id);
}

export function checkIn(store:Ledger, ctx:Context, raw:unknown) {
  role(ctx.actor,'desk','fitter','manager');
  const d=object(raw,['id','revision']);
  const slot=store.get('appointments',key(d.id,'预约'));
  const order=orderFor(store,ctx,slot.order);
  requireThat(slot.state==='booked'&&slot.revision===d.revision,'appointment-stale','预约已变动');
  requireThat(ctx.at>=slot.starts-300 && ctx.at<slot.ends,'arrival-window','尚未到店时间或预约已过');
  const issues=scheduleProblems(store,order,Math.min(slot.starts,ctx.at),slot);
  requireThat(!issues.length,'arrival-blocked','当前无法办到店：'+issues.join(', '));
  return store.update('appointments',{...slot,state:'checked-in',arrivedAt:ctx.at,revision:slot.revision+1});
}

export function closeSlot(store:Ledger, ctx:Context, raw:unknown) {
  role(ctx.actor,'desk','fitter','manager');
  const d=object(raw,['id','revision','outcome','reason']);
  const slot=store.get('appointments',key(d.id,'预约'));
  orderFor(store,ctx,slot.order);
  requireThat(slot.revision===d.revision,'appointment-stale','预约已变动');
  const state=choice(d.outcome,['cancelled','missed','finished'],'预约结果');
  if (state==='finished') {
    requireThat(slot.state==='checked-in','arrival','只有实际到店可以登记办结');
    requireThat(ctx.actor.role==='manager'||ctx.actor.id===slot.person,'slot-staff','需预约人员确认办结',403);
    if (slot.type==='fitting') {
      const order=store.get('orders',slot.order);
      const count=new Set(store.list('fittings',order.id).filter(v=>v.slot===slot.id).map(v=>v.garment)).size;
      requireThat(count>0,'fitting-result','本次到店应至少登记一件真实试身结果');
    }
  } else {
    requireThat(slot.state==='booked','appointment-state','已办理到店不能取消或视为爽约');
    if (state==='missed') requireThat(ctx.at>=slot.ends,'appointment-time','须等预约结束后再记未到');
  }
  return store.update('appointments',{...slot,state,revision:slot.revision+1,
    reason:text(d.reason,'办理说明'),completedAt:ctx.at});
}

export function suspendBay(store:Ledger, ctx:Context, raw:unknown) {
  role(ctx.actor,'manager');
  const d=object(raw,['bay','pause','reason']);
  const bay=store.get('bays',key(d.bay,'试身间'));
  const paused=boolean(d.pause,'是否停用');
  const reason=text(d.reason,'开放调整说明');
  requireThat(bay.paused!==paused,'bay-state','试身间已处于指定状态');
  requireThat(!paused||!store.list('appointments').some(r=>r.bay===bay.id&&r.state==='checked-in'),
    'bay-occupied','房间实际有人，须先结束服务');
  const affected=store.list('appointments').filter(r=>r.bay===bay.id&&r.state==='booked'&&r.ends>ctx.at);
  return {bay:store.update('bays',{...bay,paused}),reason,affected:affected.map(r=>r.id)};
}

export function slots(store:Ledger, order:Order, at:number, raw:unknown) {
  const d=object(raw,['type','from','until','length','accessible']);
  const type=choice(d.type,activities,'用途');
  const from=time(d.from,'查询开始');
  const until=time(d.until,'查询结束');
  const length=number(d.length,'预约长度分钟',5,240)*60;
  const accessible=boolean(d.accessible,'无障碍');
  requireThat(from>=at && until>from && until-from<=7*86400,'calendar-range','查询窗口须在七天内且不早于现在',400);
  const bays=store.list('bays',order.location);
  const staff=[...new Set(store.list('shifts').filter(s=>s.location===order.location&&s.can.includes(type)).map(s=>s.person))].sort();
  const results:Array<{bay:string;person:string;starts:number;ends:number}>=[];
  for (let starts=from;starts+length<=until && results.length<80;starts+=900) {
    for (const bay of bays) {
      for (const person of staff) {
        const row={id:'',bay:bay.id,person,type,starts,ends:starts+length,accessible};
        if (!scheduleProblems(store,order,at,row).length) {
          results.push({bay:bay.id,person,starts,ends:row.ends});
          if (results.length===80) return results;
        }
      }
    }
  }
  return results;
}
