import assert from 'node:assert/strict';
import {test} from 'node:test';
import {accepted,cutFor,harness,intake,inventory,measurements,pattern,proposal,roll,start} from './harness.js';

test('量体归属、整厘米换算与连续修订',async t=>{
  const h=await harness();
  t.after(h.cleanup);
  await h.command('desk1','order-open',intake());
  await h.command('desk2','measure',measurements(),'role');
  const first=await h.command('fit1','measure',measurements());
  assert.equal(first.units,'mm');
  assert.equal(first.dimensions.chest,900);
  assert.equal(first.dimensions.arm,510);
  await h.command('fit1','measure',{...measurements('m2'),previous:'m1',
    dimensions:{chest:91,waist:82,length:65,arm:51}});
  await h.command('fit1','measure',{...measurements('m3'),previous:'m1'},'measurement-stale');
  const history=await h.query('fit1','measurements/c1');
  assert.equal(history.length,2);
  assert.deepEqual(history.filter((r:any)=>r.latest).map((r:any)=>r.id),['m2']);
  assert.equal(history.find((r:any)=>r.id==='m1').dimensions.chest,900);
  const outsider=await h.call('/v1/orders/o1/summary','desk2');
  assert.equal(outsider.http,403);
  const anonymous=await h.call('/v1/orders/o1/summary',null);
  assert.equal(anonymous.http,401);
});

test('留料失效后再利用，不过期报价仍占用且不重复领取',async t=>{
  const h=await harness();
  t.after(h.cleanup);
  const first=await inventory(h);
  const held=await h.query('stock1','stock/bund');
  const silk=held.find((r:any)=>r.id==='s1');
  assert.equal(silk.reservations.length,2);
  assert.equal(silk.usable,16000-first.pieces.filter((p:any)=>p.roll==='s1')
    .reduce((n:number,p:any)=>n+p.end-p.start,0));
  h.advance(start+600);
  const freed=await h.query('stock1','stock/bund');
  assert.equal(freed.find((r:any)=>r.id==='s1').usable,16000);
  await h.command('desk1','quote-accept',{order:'o1',quote:'q1'},'quote-inactive');
  const expired=await h.command('stock1','quote-expire',{location:'bund'});
  assert.deepEqual(expired.expired,['q1']);
  const proposal2={...proposal('q2'),expires:start+900};
  const next=await h.command('desk1','quote-offer',proposal2);
  assert.equal(next.quote.previous,undefined);
  assert.deepEqual(next.pieces.map((x:any)=>x.start),first.pieces.map((x:any)=>x.start));
  await h.command('desk1','quote-accept',{order:'o1',quote:'q2'});
  const quoteList=await h.query('desk1','orders/o1/quotes');
  assert.deepEqual(quoteList.map((v:any)=>v.state),['expired','accepted']);
});

test('锁定报价的版型及尺寸不随新版本更新',async t=>{
  const h=await harness();
  t.after(h.cleanup);
  const initial=await inventory(h);
  await h.command('manager1','pattern-add',pattern('p3',3),'pattern-version');
  await h.command('manager1','pattern-add',{...pattern('p2',2),labour:350000});
  await h.command('manager1','pattern-retire',{id:'p1',reason:'新款替代旧款'});
  await h.command('fit1','measure',{...measurements('m2'),previous:'m1',
    dimensions:{chest:112,waist:85,length:65,arm:50}});
  await h.command('desk1','quote-accept',{order:'o1',quote:'q1'});
  const current=await h.query('desk1','orders/o1/quotes');
  assert.equal(current[0].pattern,'p1');
  assert.equal(current[0].profile,'m1');
  assert.equal(current[0].total,initial.quote.total);
  const p=await h.query('manager1','patterns/jacket');
  assert.equal(p[0].id,'p2');
  assert.equal(p[1].retired,true);
});

test('同色组寻找可行布局，费用按实际毫米向上取分',async t=>{
  const h=await harness();
  t.after(h.cleanup);
  await h.command('manager1','pattern-add',pattern());
  await h.command('stock1','roll-add',roll('cheap','silk','blue',950,127));
  await h.command('stock1','roll-add',roll('good1','silk','green',960,413));
  await h.command('stock1','roll-add',roll('good2','silk','green',960,621));
  await h.command('stock1','roll-add',roll('inner','lining','white',4000,273));
  await h.command('desk1','order-open',intake());
  await h.command('fit1','measure',measurements());
  const quote=await h.command('desk1','quote-offer',proposal());
  const outer=quote.pieces.filter((p:any)=>p.part!=='inside');
  assert.deepEqual(new Set(outer.map((r:any)=>r.roll)),new Set(['good1','good2']));
  const price=quote.pieces.reduce((sum:number,p:any)=>sum+Math.ceil((p.end-p.start)*p.unitPrice/1000),0);
  assert.equal(quote.quote.material,price);
  assert.equal(quote.quote.total,price+5000);
  assert.equal(quote.quote.deposit,Math.ceil(quote.quote.total/4));
});

test('新报瑕疵阻止实际落剪，并能按部位核对影响',async t=>{
  const h=await harness();
  t.after(h.cleanup);
  const init=await accepted(h);
  const piece=init.pieces.find((p:any)=>p.part==='sleeve');
  const fault=await h.command('stock1','roll-defect',{roll:piece.roll,start:piece.start+3,
    end:piece.start+10,reason:'光照下看到一道纱节'});
  assert.equal(fault.affected[0].piece,piece.id);
  await h.command('cut1','cut',cutFor(init),'cut-stock');
  const q=await h.query('cut1','orders/o1/cloth');
  const entry=q.rolls.flatMap((r:any)=>r.items).find((r:any)=>r.part==='sleeve');
  assert.equal(entry.currentCanCut,false);
  assert.equal(entry.defectOverlap[0].end-entry.defectOverlap[0].start,7);
  const reassess=await h.query('stock1','cloth-lots/bund?shade=green');
  assert.deepEqual(reassess.followUp.notYetCut,[piece.id]);
  assert.equal(reassess.followUp.releasedToCustomer.length,0);
  const state=await h.query('cut1','orders/o1/production');
  assert.deepEqual(state.awaitingCut,[]);
  assert.equal(state.garments[0].cutPieces,0);
});

test('替代报价失败回滚，原配料、占用与版本继续有效',async t=>{
  const h=await harness();
  t.after(h.cleanup);
  const first=await inventory(h);
  const old=h.revision;
  await h.command('desk1','quote-offer',{...proposal('q2'),deadline:start+1000},'deadline');
  assert.equal(h.revision,old);
  const q=await h.query('desk1','orders/o1/quotes');
  assert.equal(q.length,1);
  assert.equal(q[0].state,'offered');
  assert.equal(q[0].pieces.length,first.pieces.length);
  await h.command('desk1','quote-accept',{order:'o1',quote:'q1'});
  await h.command('cut1','cut',cutFor(first),'deposit');
  const plan=await h.query('cut1','orders/o1/production');
  assert.equal(plan.state,'accepted');
  assert.equal(plan.garments[0].cutPieces,0);
});

test('退款引用原收款，取消释放衣料和预约',async t=>{
  const h=await harness();
  t.after(h.cleanup);
  const initial=await accepted(h);
  const amount=initial.quote.deposit;
  await h.command('desk1','order-cancel',{order:'o1',reason:'顾客取消'},'refund-outstanding');
  await h.command('cash1','refund',{id:'f1',order:'o1',payment:'pay1',amount:amount+1,
    externalRef:'credit-1'},'refund-exceeds');
  const refund=await h.command('cash1','refund',{id:'f1',order:'o1',payment:'pay1',amount,
    externalRef:'credit-1'});
  assert.equal(refund.transaction.method,'card');
  assert.equal(refund.net,0);
  await h.command('desk1','order-cancel',{order:'o1',reason:'顾客取消'});
  const status=await h.query('desk1','orders/o1/summary');
  assert.equal(status.state,'cancelled');
  const rolls=await h.query('stock1','stock/bund');
  assert.ok(rolls.every((r:any)=>r.reservations.length===0));
  const sums=await h.query('cash1','turnover/bund?from=10000&until=10001');
  assert.equal(sums.items[0].received,amount);
  assert.equal(sums.items[0].refunded,amount);
  assert.equal(sums.items[0].closingBalance,0);
});

test('相同请求重试、不同内容冲突与多个命令竞争',async t=>{
  const h=await harness();
  t.after(h.cleanup);
  const first=h.request('desk1','order-open',intake(),'same-request');
  const competing=h.request('desk1','order-open',intake('o2','c2'));
  const both=await Promise.all([first(),competing()]);
  assert.equal(both.filter(v=>v.http===200).length,1);
  assert.equal(both.filter(v=>v.data.error==='stale').length,1);
  const winner=both.find(v=>v.http===200)!;
  h.revision=winner.data.revision;
  await h.restart();
  if (both[0].http===200) {
    assert.deepEqual(await first(),both[0]);
    const mismatch=h.request('desk1','order-open',intake('other','someone'),'same-request');
    assert.equal((await mismatch()).data.error,'request-reuse');
  } else {
    assert.deepEqual(await competing(),both[1]);
  }
  const health=await h.call('/health',null);
  assert.equal(health.data.revision,1);
});
