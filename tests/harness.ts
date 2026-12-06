import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {once} from 'node:events';
import type {AddressInfo} from 'node:net';
import {Ledger} from '../src/ledger.js';
import {directory,Workbench} from '../src/http/workbench.js';
import {credentials,gateway} from '../src/http/gateway.js';

export const start=10000;
const staff=directory(JSON.parse(readFileSync('examples/staff.json','utf8')));
const keys=Object.fromEntries([...staff.keys()].map(id=>[id,'test-only-atelier-'+id+'-0123456789']));

export async function harness() {
  const folder=await mkdtemp(join(tmpdir(),'atelier-service-'));
  const filename=join(folder,'orders.sqlite');
  let ledger=new Ledger(filename);
  let revision=0;
  let sequence=0;
  let now=start;
  const make=()=>{
    const work=new Workbench(ledger,staff);
    return gateway(work,credentials(work,keys),()=>now);
  };
  let server=make();
  async function bind() {
    server.listen(0,'127.0.0.1');
    await once(server,'listening');
    const address=server.address() as AddressInfo;
    return 'http://127.0.0.1:'+address.port;
  }
  let base=await bind();

  async function call(path:string, actor:string|null, options:RequestInit={}) {
    const headers:Record<string,string>={};
    if (actor) {
      headers['X-Atelier-Actor']=actor;
      headers.Authorization='Bearer '+(keys[actor]??'invalid-token');
    }
    const response=await fetch(base+path,{...options,headers:{...headers,...options.headers}});
    const data=await response.json() as any;
    return {http:response.status,data};
  }
  function request(actor:string,action:string,body:unknown,requestId='r'+(++sequence)) {
    const payload={request:requestId,expected:revision,action,body};
    return ()=>call('/v1/commands',actor,{
      method:'POST',
      headers:{'Content-Type':'application/json'},
      body:JSON.stringify(payload)
    });
  }
  async function command(actor:string,action:string,body:unknown,expected?:string) {
    const {http,data}=await request(actor,action,body)();
    if (expected) {
      assert.equal(data.error,expected,JSON.stringify(data));
      assert.ok(http>=400 && http<500);
      return data;
    }
    assert.equal(http,200,JSON.stringify(data));
    assert.equal(data.revision,revision+1);
    revision=data.revision;
    return data.result;
  }
  async function query(actor:string,path:string) {
    const row=await call('/v1/'+path,actor);
    assert.equal(row.http,200,JSON.stringify(row));
    return row.data.result;
  }
  async function stop() {
    await new Promise<void>((resolve,reject)=>server.close(error=>error?reject(error):resolve()));
    ledger.close();
  }
  return {
    command,query,request,call,
    get revision(){return revision;},
    set revision(value:number){revision=value;},
    get now(){return now;},
    advance(value:number){assert.ok(value>=now);now=value;},
    async restart(){
      await stop();
      ledger=new Ledger(filename);
      server=make();
      base=await bind();
      const recorded=await call('/health',null);
      assert.equal(recorded.data.revision,revision);
    },
    async cleanup(){
      await stop();
      await rm(folder,{recursive:true,force:true});
    }
  };
}

export type Harness=Awaited<ReturnType<typeof harness>>;

export const fitPart=(code:string,clothClass='silk',kind='body',shadeGroup:string|null='shell')=>({
  code,kind,axis:kind==='sleeves'?'arm':'chest',minimum:kind==='sleeves'?300:600,maximum:1500,
  allowance:20,increment:20,baseLength:580,clothClass,shadeGroup
});
export const pattern=(id='p1', revision=1, fittings=2)=>({
  id,family:'jacket',revision,currency:'CNY',labour:5000,depositBps:2500,
  fittings,preparationMinutes:15,collectionMinutes:10,buildMinutes:100,maxGarments:3,
  parts:[fitPart('body'),fitPart('sleeve','silk','sleeves'),fitPart('inside','lining','lining',null)]
});
export const roll=(id:string,clothClass='silk',shade='green',length=16000,unitPrice=600)=>({
  id,clothClass,shade,length,unitPrice,location:'bund'
});
export const intake=(id='o1',customer='c1',channel='counter')=>({id,customer,channel,location:'bund'});
export const measurements=(id='m1',customer='c1')=>({
  id,customer,units:'cm',dimensions:{chest:90,waist:80,length:65,arm:51}
});
export const proposal=(id='q1',order='o1',profile='m1',quantity=1)=>({
  id,order,profile,quantity,pattern:'p1',expires:start+600,deadline:start+50000
});
export const room=(id='r1',accessible=true)=>({
  id,location:'bund',supported:['measure','fitting','collection'],
  opens:start,closes:start+50000,minMinutes:10,maxMinutes:75,accessible
});
export const appointment=(id:string,type:string,starts:number,extra:Record<string,unknown>={})=>({
  id,type,bay:'r1',person:type==='collection'?'desk1':'fit1',starts,
  ends:starts+1200,accessible:false,order:'o1',...extra
});

export async function inventory(h:Harness, garments=1, fittings=2) {
  await h.command('manager1','pattern-add',pattern('p1',1,fittings));
  await h.command('stock1','roll-add',roll('s1'));
  await h.command('stock1','roll-add',roll('l1','lining','white'));
  await h.command('desk1','order-open',intake());
  await h.command('fit1','measure',measurements());
  return h.command('desk1','quote-offer',proposal('q1','o1','m1',garments));
}

export async function registerCalendar(h:Harness) {
  await h.command('manager1','room-add',room());
  await h.command('manager1','room-add',room('r2',false));
  await h.command('manager1','shift-add',{id:'s-fit1',location:'bund',person:'fit1',
    starts:start,ends:start+50000,can:['measure','fitting']});
  await h.command('manager1','shift-add',{id:'s-fit2',location:'bund',person:'fit2',
    starts:start,ends:start+50000,can:['measure','fitting']});
  await h.command('manager1','shift-add',{id:'s-desk1',location:'bund',person:'desk1',
    starts:start,ends:start+50000,can:['collection']});
}

export async function accepted(h:Harness,garments=1,fittings=2) {
  const baseline=await inventory(h,garments,fittings);
  await h.command('desk1','quote-accept',{order:'o1',quote:'q1'});
  await h.command('cash1','payment',{id:'pay1',order:'o1',amount:baseline.quote.deposit,
    method:'card',externalRef:'card-1'});
  return baseline;
}

export function cutFor(quote:any,garment=1,ticket='assembly-'+garment) {
  return {order:'o1',garment,ticket,assigned:'cut1',
    checkedPieces:quote.pieces.filter((p:any)=>p.garment===garment).map((p:any)=>p.id)};
}

export async function finishWork(h:Harness,ticket:string,owner='cut1') {
  const began=await h.command(owner,'ticket-start',{ticket});
  assert.equal(began.state,'started');
  const done=await h.command(owner,'ticket-done',{ticket,note:'已按实物和工票检查'});
  assert.equal(done.state,'done');
}

export async function fitVisit(h:Harness,id:string,when:number) {
  await h.command('desk1','visit-book',appointment(id,'fitting',when));
  h.advance(when);
  const arrival=await h.command('desk1','visit-arrive',{id,revision:1});
  assert.equal(arrival.state,'checked-in');
}

export const fit=(id:string,slot:string,garment=1)=>({
  id,slot,garment,order:'o1',profile:'m1',outcome:'pass',adjustments:[]
});
export const inspect=(id:string,ticket:string,garment=1)=>({
  id,order:'o1',garment,ticket,result:'pass',issues:[]
});

export const westRoll=(id:string,clothClass='silk',shade='green',length=16000,unitPrice=600)=>({
  ...roll(id,clothClass,shade,length,unitPrice),location:'west'
});
export const westIntake=(id='w1',customer='w1',channel='counter')=>({
  id,customer,channel,location:'west'
});
export const westProposal=(id='wq1',order='w1',profile='wm1',quantity=1)=>({
  id,order,profile,quantity,pattern:'p1',expires:start+600,deadline:start+50000
});
export const transfer=(id:string,segments:Array<{start:number;end:number}>,expectedAt=start+300,
  to='west')=>({id,roll:'s1',to,segments,expectedAt});
export const received=(segments:Array<{start:number;end:number}>,evidence='sign-1')=>
  segments.map(s=>({...s,state:'received',evidence}));

export async function westShop(h:Harness) {
  await h.command('manager1','pattern-add',pattern('p1',1,2));
  await h.command('stock1','roll-add',roll('s1'));
  await h.command('stock1','roll-add',roll('l1','lining','white'));
  await h.command('stock2','roll-add',westRoll('w1roll','silk','green',6000,610));
  await h.command('stock2','roll-add',westRoll('wl1','lining','white',4000,273));
  await h.command('desk1','order-open',intake('o1','c1'));
  await h.command('fit1','measure',measurements('m1','c1'));
  await h.command('desk2','order-open',westIntake('w1','c2'));
  await h.command('fit3','measure',measurements('wm1','c2'));
}
