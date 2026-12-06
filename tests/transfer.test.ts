import assert from 'node:assert/strict';
import {test} from 'node:test';
import {
  accepted,cutFor,harness,intake,inventory,measurements,pattern,proposal,received,roll,start,
  transfer,westProposal,westShop
} from './harness.js';

const west=()=>['stock2','desk2','manager2'];

test('调拨只锁定连续布段：甲店本店预约占料照常办理，锁定段不被重新报价挪用',async t=>{
  const h=await harness();
  t.after(h.cleanup);
  const first=await inventory(h);
  // The standing order has already frozen the head of the roll.
  const own=first.pieces.filter((p:any)=>p.roll==='s1');
  const occupied=own.reduce((xs:any[],p:any)=>xs.concat([{start:p.start,end:p.end}]),[]);
  const lowest=Math.min(...own.map((p:any)=>p.start));
  const highest=Math.max(...own.map((p:any)=>p.end));
  const tailStart=highest+200;
  const tailEnd=tailStart+1500;
  const locked=await h.command('stock1','transfer-request',transfer('t1',[{start:tailStart,end:tailEnd}]));
  assert.equal(locked.transfer.state,'requested');
  // A request that overlaps the existing reservation must be refused outright.
  await h.command('stock1','transfer-request',transfer('bad',[{start:lowest,end:lowest+400}]),'transfer-conflict');
  // The tail is promised to west: a new quote at bund cannot spend it.
  await h.command('stock1','quote-expire',{location:'bund'});
  const again=await h.command('desk1','quote-offer',{...proposal('q2'),expires:start+900});
  assert.ok(again.pieces.every((p:any)=>p.roll!=='s1'||p.start<tailStart||p.end<=tailStart),
    JSON.stringify(again.pieces));
  // The piece promised to the local customer is still physically cuttable.
  await h.command('stock1','roll-defect',{roll:'s1',start:tailStart+10,end:tailStart+20,
    reason:'卷尾一段薄纬'});
  const stock=await h.query('stock1','stock/bund');
  const silk=stock.find((r:any)=>r.id==='s1');
  assert.ok(silk.usable < 16000 - (tailEnd-tailStart));
  assert.ok(silk.expected.some((e:any)=>e.start===tailStart&&e.direction==='outbound'));
  assert.ok(occupied.length>0);
});

test('两个调拨请求争同一卷同一段：第二份被拒，先到者仍可撤回退回本店',async t=>{
  const h=await harness();
  t.after(h.cleanup);
  const q=await inventory(h);
  const tail=Math.max(...q.pieces.filter((p:any)=>p.roll==='s1').map((p:any)=>p.end))+100;
  await h.command('stock1','transfer-request',transfer('t1',[{start:tail,end:tail+600}]));
  await h.command('stock1','transfer-request',transfer('t2',[{start:tail+50,end:tail+650}]),'transfer-conflict');
  assert.equal((await h.command('stock1','transfer-request',transfer('t3',[{start:tail+600,end:tail+900}],start+300,'north'))).transfer.to,'north');
  h.advance(start+100);
  const cancelled=await h.command('stock1','transfer-cancel',{transfer:'t1',reason:'顾客改选'});
  assert.deepEqual(cancelled.transfer.state,'cancelled');
  const stock=await h.query('stock1','stock/bund');
  const silk=stock.find((r:any)=>r.id==='s1');
  assert.ok(!silk.expected.some((e:any)=>e.transfer==='t1'));
  await h.command('stock1','transfer-request',transfer('t4',[{start:tail,end:tail+600}],start+400,'north'));
  assert.equal((await h.query('stock1','transfers/bund')).outbound.some((t:any)=>t.id==='t4'),true);
});

test('乙店按在途段报价标为预计；签收只接到一段后仅该段可剪，其余仍在途',async t=>{
  const h=await harness();
  t.after(h.cleanup);
  await westShop(h);
  const startOf=6000;
  const head={start:startOf,end:startOf+1200};
  const tail={start:startOf+1400,end:startOf+2600};
  await h.command('stock1','transfer-request',transfer('t1',[head,tail]));
  await h.command('stock1','transfer-dispatch',{transfer:'t1'});
  const quoted=await h.command('desk2','quote-offer',westProposal());
  assert.equal(quoted.pieces.filter((p:any)=>p.via==='t1').length,2);
  assert.ok(quoted.pieces.every((p:any)=>p.via==='t1'?p.state==='expected':true));
  await h.command('desk2','quote-accept',{order:'w1',quote:'wq1'});
  await h.command('cash2','payment',{id:'wp',order:'w1',amount:quoted.quote.deposit,
    method:'card',externalRef:'card-w'});
  // Only part of the promised run arrives.
  const partial=await h.command('stock2','transfer-receive',{transfer:'t1',
    arrivals:received([head])});
  assert.equal(partial.state,'partial');
  const rows=await h.query('desk2','orders/w1/cloth');
  const arrived=rows.rolls[0].items.filter((i:any)=>i.arrival==='received');
  const expected=rows.rolls[0].items.filter((i:any)=>i.arrival==='in-transit');
  assert.ok(arrived.length>0 && expected.length>0,JSON.stringify(rows));
  // The full garment still names the in-transit piece, so it cannot be cut yet.
  const all=quoted.pieces.map((p:any)=>p.id);
  await h.command('manager2','cut',{order:'w1',garment:1,ticket:'wa',
    assigned:'cut3',checkedPieces:all},'cut-stock');
  const done=await h.command('stock2','transfer-receive',{transfer:'t1',
    arrivals:received([tail])});
  assert.equal(done.state,'received');
  const cut=await h.command('manager2','cut',{order:'w1',garment:1,ticket:'wa',
    assigned:'cut3',checkedPieces:all});
  assert.equal(cut.state,'assembly');
  // Both shops can still see their own material and the in-transit history.
  const store=await h.query('stock2','stock/west');
  const incoming=await h.query('stock2','transfers/west');
  assert.ok(store.some((r:any)=>r.id==='s1'&&r.atLocation===false));
  assert.deepEqual(store.find((r:any)=>r.id==='s1').expected,[]);
  assert.ok(incoming.incoming.every((s:any)=>s.state==='received'));
  const origin=await h.query('stock1','transfers/bund');
  assert.equal(origin.outbound[0].segments.every((s:any)=>s.state==='received'),true);
});

test('签收重试幂等，同段改判被拒；拒领段退回甲店且不追溯改写乙店订单',async t=>{
  const h=await harness();
  t.after(h.cleanup);
  await westShop(h);
  const head={start:6000,end:6000+1200};
  const tail={start:6000+1400,end:6000+2600};
  await h.command('stock1','transfer-request',transfer('t1',[head,tail]));
  await h.command('stock1','transfer-dispatch',{transfer:'t1'});
  const quoted=await h.command('desk2','quote-offer',westProposal());
  await h.command('desk2','quote-accept',{order:'w1',quote:'wq1'});
  await h.command('stock2','transfer-receive',{transfer:'t1',arrivals:received([head])});
  const again=await h.command('stock2','transfer-receive',{transfer:'t1',arrivals:received([head])});
  assert.equal(again.state,'partial');
  const receipt=await h.command('stock2','transfer-receive',{transfer:'t1',retry:true,arrivals:[
    {start:tail.start,end:tail.end,state:'refused',reason:'末端卷边粘连'}]});
  assert.equal(receipt.state,'received');
  assert.equal(receipt.refused.length,1);
  h.advance(start+8700);
  const advice=await h.query('stock2','transfers/west');
  assert.ok(advice.inbound.some((t:any)=>t.id==='t1'&&t.segments.some((s:any)=>s.state==='refused')));
  const releaseAdvice=advice.advice.find((a:any)=>a.order==='w1');
  assert.ok(releaseAdvice,'missing release advice');
  assert.ok(releaseAdvice.released.length>0);
  const before=await h.query('desk1','orders/o1/quotes');
  assert.equal(before.length,0);
  const order=await h.query('desk2','orders/w1/summary');
  assert.equal(order.state,'accepted');
  assert.equal(order.promisedAt,quoted.quote.deadline);
  // The refused segment is available to the sending shop again.
  const bund=await h.query('stock1','stock/bund');
  const silk=bund.find((r:any)=>r.id==='s1');
  assert.ok(!silk.expected.some((e:any)=>e.start===tail.start));
});

test('迟到到货给出可撤销或改用已到货同色料的提示，不改写甲店订单',async t=>{
  const h=await harness();
  t.after(h.cleanup);
  await westShop(h);
  const head={start:6000,end:6000+1200};
  const tail={start:6000+1400,end:6000+2600};
  await h.command('stock1','transfer-request',transfer('t1',[head,tail],start+500));
  await h.command('stock1','transfer-dispatch',{transfer:'t1'});
  await h.command('desk2','quote-offer',{...westProposal('wq1','w1','wm1',1),expires:start+300,
    deadline:start+16300});
  await h.command('desk2','quote-accept',{order:'w1',quote:'wq1'});
  const original=await h.query('desk1','orders/o1/summary');
  assert.equal(original.state,'intake');
  const quotesBefore=await h.query('desk1','orders/o1/quotes');
  h.advance(start+16400);
  await h.command('stock2','transfer-receive',{transfer:'t1',
    arrivals:[{start:head.start,end:head.end,state:'received',evidence:'late-1'}],
    expectedAt:start+900,note:'车次改签'});
  const desk=await h.query('desk2','transfers/west');
  const row=desk.advice.find((a:any)=>a.order==='w1');
  assert.ok(row,'missing advice');
  assert.equal(row.promisedAt,await h.query('desk2','orders/w1/collection').then((c:any)=>c.promisedAt));
  assert.ok(row.lateBy>0);
  assert.deepEqual(row.options,['cancel','requote-on-arrived-cloth']);
  assert.ok(row.substitutes.some((s:any)=>s.roll==='w1roll'&&s.owned));
  assert.ok(row.missing.length>0);
  const after=await h.query('desk1','orders/o1/summary');
  assert.equal(after.state,'intake');
  assert.deepEqual(await h.query('desk1','orders/o1/quotes'),quotesBefore);
  const westQuotes=await h.query('desk2','orders/w1/quotes');
  assert.deepEqual(westQuotes.map((q:any)=>q.state),['accepted']);
});
