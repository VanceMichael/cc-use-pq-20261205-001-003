import assert from 'node:assert/strict';
import {accepted,appointment,cutFor,finishWork,fit,fitVisit,harness,inspect,registerCalendar,start} from './harness.js';

const h=await harness();
try {
  const offer=await accepted(h,1,2);
  await registerCalendar(h);
  const cut=await h.command('cut1','cut',cutFor(offer));
  assert.equal(cut.cut.length,3);
  assert.equal(cut.state,'assembly');
  await finishWork(h,'assembly-1');
  await fitVisit(h,'visit1',start+1200);
  const first=await h.command('fit1','fitting',{...fit('f1','visit1'),outcome:'adjust',
    adjustments:[{part:'sleeve',delta:-14,comment:'手臂放平时袖口偏长'}],ticket:'work2',assigned:'cut1'});
  assert.equal(first.ticket.previous,'assembly-1');
  assert.equal(first.fitting.round,1);
  await h.command('fit1','visit-close',{id:'visit1',revision:2,outcome:'finished',reason:'首次试穿完成'});
  await finishWork(h,'work2');
  await fitVisit(h,'visit2',start+3000);
  const second=await h.command('fit1','fitting',fit('f2','visit2'));
  assert.equal(second.fitting.outcome,'pass');
  assert.equal(second.fitting.round,2);
  await h.command('fit1','visit-close',{id:'visit2',revision:2,outcome:'finished',reason:'第二次试穿完成'});
  await h.command('cut1','finish-issue',{order:'o1',garment:1,ticket:'finish1',assigned:'cut1'});
  await finishWork(h,'finish1');
  const checked=await h.command('inspect1','inspection',inspect('check1','finish1'));
  assert.equal(checked.state,'ready');
  await h.command('desk1','visit-book',appointment('pickup','collection',start+5000));
  h.advance(start+5000);
  await h.command('desk1','visit-arrive',{id:'pickup',revision:1});
  const release={id:'receipt1',order:'o1',channel:'counter',collector:'现场取衣凭单',quantity:1,appointment:'pickup'};
  await h.command('desk1','release',release,'release-gate');
  await h.command('cash1','payment',{id:'pay2',order:'o1',
    amount:offer.quote.total-offer.quote.deposit,method:'card',externalRef:'card-2'});
  const deliver=h.request('desk1','release',release);
  const completed=await deliver();
  assert.equal(completed.http,200);
  assert.equal(completed.data.result.order.state,'delivered');
  h.revision=completed.data.revision;
  await h.restart();
  assert.deepEqual(await deliver(),completed);
  const view=await h.query('desk1','orders/o1/collection');
  assert.equal(view.appointments[0].state,'finished');
  assert.equal(view.receipts.length,1);
  assert.equal(view.receipts[0].id,'receipt1');
  assert.equal(view.deliveredAt,start+5000);
  const history=await h.query('desk1','orders/o1/history?limit=100');
  const releaseEvents=history.items.filter((r:{action:string})=>r.action==='release');
  assert.equal(releaseEvents.length,1);
  const report=await h.query('cash1','turnover/bund?from=10000&until=15100');
  assert.equal(report.items[0].handedOff,1);
  assert.equal(report.items[0].received,offer.quote.total);
  assert.equal(report.items[0].closingBalance,0);
  console.log(JSON.stringify({order:view.order,state:view.state,fittings:[first.fitting.outcome,second.fitting.outcome],
    payments:report.items[0].received,receipt:view.receipts[0].id,restart:'verified'}));
} finally {
  await h.cleanup();
}
