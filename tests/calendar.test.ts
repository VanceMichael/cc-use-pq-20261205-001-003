import assert from 'node:assert/strict';
import {test} from 'node:test';
import {accepted,appointment,cutFor,finishWork,fit,fitVisit,harness,intake,inspect,registerCalendar,start} from './harness.js';

test('分配试身间时独立核对人员、空间与无障碍',async t=>{
  const h=await harness();
  t.after(h.cleanup);
  await registerCalendar(h);
  await h.command('desk1','order-open',intake());
  await h.command('desk1','order-open',intake('o2','c2'));
  const begins=start+900;
  await h.command('desk1','visit-book',appointment('visit1','measure',begins,{accessible:true}));
  const bad=await h.command('desk1','visit-book',appointment('visit2','measure',begins,
    {order:'o2',bay:'r2',accessible:true}),'appointment-invalid');
  assert.match(bad.message,/access/);
  assert.match(bad.message,/person-conflict/);
  const eligible=await h.query('desk1',
    'orders/o2/slots?type=measure&from=10900&until=12100&length=20&accessible=0');
  assert.deepEqual(eligible,[{bay:'r2',person:'fit2',starts:10900,ends:12100}]);
  const clear=await h.command('desk1','visit-book',appointment('visit2','measure',begins,
    {order:'o2',bay:'r2',person:'fit2'}));
  assert.equal(clear.state,'booked');
});

test('已到店时段真实占用，房间停用与工时按事实回读',async t=>{
  const h=await harness();
  t.after(h.cleanup);
  await registerCalendar(h);
  await h.command('desk1','order-open',intake());
  await h.command('desk1','order-open',intake('o2','c2'));
  const slot=start+900;
  await h.command('desk1','visit-book',appointment('slot1','measure',slot));
  h.advance(slot-30);
  const arrived=await h.command('desk1','visit-arrive',{id:'slot1',revision:1});
  assert.equal(arrived.arrivedAt,slot-30);
  await h.command('desk1','visit-arrive',{id:'slot1',revision:1},'appointment-stale');
  await h.command('manager1','room-suspend',{bay:'r1',pause:true,reason:'临时维护'},'bay-occupied');
  const next=appointment('slot2','measure',slot+1300,{order:'o2'});
  const rejected=await h.command('desk1','visit-book',next,'appointment-invalid');
  assert.match(rejected.message,/bay-conflict/);
  h.advance(slot+1300);
  await h.command('fit1','visit-close',{id:'slot1',revision:2,outcome:'finished',reason:'量体完毕'});
  const review=await h.query('desk1','utilisation/bund?from=10000&until=15000');
  const bay=review.rooms.find((v:any)=>v.bay==='r1');
  assert.equal(bay.scheduled,1200);
  assert.equal(bay.occupied,1330);
  assert.equal(bay.late,100);
  assert.equal(bay.early,30);
  await h.command('desk1','visit-book',next);
  const suspension=await h.command('manager1','room-suspend',{bay:'r1',pause:true,reason:'结束后维护'});
  assert.deepEqual(suspension.affected,['slot2']);
  await h.command('desk1','visit-arrive',{id:'slot2',revision:1},'arrival-blocked');
});

test('只有真正过期预约可标未到，改期使用新修订号',async t=>{
  const h=await harness();
  t.after(h.cleanup);
  await registerCalendar(h);
  await h.command('desk1','order-open',intake());
  const starts=start+1100;
  await h.command('desk1','visit-book',appointment('slot','measure',starts));
  const later=appointment('slot','measure',starts+800,{revision:1});
  const updated=await h.command('desk1','visit-book',later);
  assert.equal(updated.revision,2);
  assert.equal(updated.starts,starts+800);
  await h.command('desk1','visit-book',later,'appointment-stale');
  const close={id:'slot',revision:2,outcome:'missed',reason:'顾客没有到场'};
  await h.command('desk1','visit-close',close,'appointment-time');
  h.advance(updated.ends);
  await h.command('desk1','visit-arrive',{id:'slot',revision:2},'arrival-window');
  const missed=await h.command('desk1','visit-close',close);
  assert.equal(missed.state,'missed');
  assert.equal(missed.revision,3);
  const usage=await h.query('desk1','utilisation/bund?from=10000&until=15500');
  assert.equal(usage.rooms.find((x:any)=>x.bay==='r1').missed,1);
});

test('修整与复检按衣件保留，复检失败后只重开相应收尾',async t=>{
  const h=await harness();
  t.after(h.cleanup);
  const initial=await accepted(h,2,1);
  await registerCalendar(h);
  const c1=await h.command('cut1','cut',cutFor(initial,1));
  assert.equal(c1.state,'cutting');
  const c2=await h.command('cut1','cut',cutFor(initial,2));
  assert.equal(c2.state,'assembly');
  await finishWork(h,'assembly-1');
  await finishWork(h,'assembly-2');
  await fitVisit(h,'visit',start+1200);
  await h.command('fit1','fitting',fit('f1','visit',1));
  await h.command('fit1','fitting',fit('f2','visit',2));
  await h.command('fit1','visit-close',{id:'visit',revision:2,outcome:'finished',reason:'两件试穿'});
  for (const garment of [1,2]) {
    await h.command('cut1','finish-issue',{order:'o1',garment,ticket:'finish-'+garment,assigned:'cut1'});
    await finishWork(h,'finish-'+garment);
  }
  await h.command('inspect1','inspection',inspect('chk-1','finish-1',1));
  const rejected=await h.command('inspect1','inspection',{...inspect('chk-2','finish-2',2),
    result:'reject',issues:[{part:'inside',reason:'内衬有一处拉线'}]});
  assert.equal(rejected.state,'finishing');
  const fix=await h.command('cut1','finish-issue',{order:'o1',garment:2,ticket:'fix-2',assigned:'cut1'});
  assert.deepEqual(fix.changes,['inside']);
  assert.equal(fix.previous,'finish-2');
  await finishWork(h,'fix-2');
  await h.command('inspect1','inspection',inspect('chk-old','finish-2',2),'check-ticket');
  const passed=await h.command('inspect1','inspection',inspect('chk-fixed','fix-2',2));
  assert.equal(passed.state,'ready');
  const r=await h.query('inspect1','orders/o1/production');
  assert.equal(r.garments[0].check.id,'chk-1');
  assert.equal(r.garments[1].check.id,'chk-fixed');
  assert.deepEqual(r.unfinishedTickets,[]);
});

test('异常只阻断相应衣件，收尾恢复后还能回看当时原因',async t=>{
  const h=await harness();
  t.after(h.cleanup);
  const initial=await accepted(h,2);
  await h.command('stock1','intervention-open',{id:'issue',order:'o1',garment:1,category:'damage',
    detail:'标签与实际面料核对不符'});
  await h.command('cut1','cut',cutFor(initial,1),'intervention');
  const next=await h.command('cut1','cut',cutFor(initial,2));
  assert.equal(next.state,'cutting');
  const pending=await h.query('desk1','orders/o1/interventions');
  assert.deepEqual(pending.affected.find((r:any)=>r.phase==='release').garments,[1]);
  await h.command('stock1','intervention-close',{id:'issue',resolution:'已确认'},'role');
  h.advance(start+480);
  await h.command('manager1','intervention-close',{id:'issue',resolution:'对照留料记录与实物，确认可使用'});
  const cleared=await h.query('desk1','orders/o1/interventions');
  assert.equal(cleared.affected.length,0);
  assert.equal(cleared.items[0].duration,480);
  await h.command('cut1','cut',cutFor(initial,1));
  const plan=await h.query('cut1','workroom/bund?until=60500');
  assert.equal(plan.summary.waiting,2);
  assert.equal(plan.summary.blocked,0);
});
