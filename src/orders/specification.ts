import type {Context, Pattern, PatternPart, Profile} from '../model.js';
import {axes, partKinds} from '../model.js';
import type {Ledger} from '../ledger.js';
import {choice, currency, key, list, maybeText, number, object, requireThat, role, unique} from '../input.js';

const profiles = (store: Ledger, customer: string) =>
  store.list('profiles',customer).sort((a,b)=>b.at-a.at || b.id.localeCompare(a.id));

export function readProfile(store: Ledger, id: string, customer: string) {
  const profile = store.get('profiles',id);
  requireThat(profile.customer===customer,'profile-owner','量体数据属于其他顾客');
  return profile;
}

export function saveMeasurement(store: Ledger, ctx: Context, raw: unknown) {
  role(ctx.actor,'fitter','manager');
  const d = object(raw,['id','customer','units','dimensions'],['previous','posture']);
  const customer = key(d.customer,'顾客');
  requireThat(ctx.actor.role==='manager'||store.list('orders',ctx.actor.location).some(order=>
    order.customer===customer&&order.state!=='cancelled'),'profile-location','须在当前门店为顾客登记受理订单',403);
  const units = choice(d.units,['mm','cm'],'单位');
  const readings = object(d.dimensions,axes);
  const dimensions = {} as Profile['dimensions'];
  const divisor = units==='mm' ? 1 : 10;
  for (const axis of axes) {
    const value = number(readings[axis],axis,Math.ceil(180/divisor),Math.floor(2400/divisor));
    dimensions[axis] = value*divisor;
  }
  const previous = d.previous===undefined ? null : key(d.previous,'前一个量体版本');
  if (previous) readProfile(store,previous,customer);
  const history = profiles(store,customer);
  const hasSuccessor = history.some(v=>v.previous===previous);
  requireThat(!hasSuccessor && (!history.length || previous !== null),
    'measurement-stale','已经有更新的量体记录，需从最新版本更正');
  const profile: Profile = {
    id:key(d.id,'量体编号'),
    customer,
    by:ctx.actor.id,
    at:ctx.at,
    units:'mm',
    dimensions,
    posture:maybeText(d.posture,'体态说明'),
    previous
  };
  return store.insert('profiles',profile,customer);
}

function part(raw: unknown): PatternPart {
  const d = object(raw,['code','kind','axis','minimum','maximum','allowance','increment',
    'baseLength','clothClass'],['shadeGroup']);
  const minimum = number(d.minimum,'适用最小尺寸',180,2400);
  const maximum = number(d.maximum,'适用最大尺寸',minimum,2400);
  return {
    code:key(d.code,'部件'),
    kind:choice(d.kind,partKinds,'部件类型'),
    axis:choice(d.axis,axes,'尺寸项'),
    minimum,
    maximum,
    allowance:number(d.allowance,'放量',0,500),
    increment:number(d.increment,'追加用布级距',1,500),
    baseLength:number(d.baseLength,'基础用布',100,5000),
    clothClass:key(d.clothClass,'面料类别'),
    shadeGroup:d.shadeGroup===undefined || d.shadeGroup===null ? null : key(d.shadeGroup,'同色组')
  };
}

export function registerPattern(store: Ledger, ctx: Context, raw: unknown) {
  role(ctx.actor,'manager');
  const d = object(raw,['id','family','revision','currency','labour','depositBps','fittings',
    'preparationMinutes','collectionMinutes','buildMinutes','maxGarments','parts']);
  const id = key(d.id,'版型');
  const family = key(d.family,'版型系列');
  const revision = number(d.revision,'版型版本',1,100000);
  const history = store.list('patterns',family);
  const previous = Math.max(0,...history.map(v=>v.revision));
  requireThat(revision===previous+1,'pattern-version','版型修订需要连续登记');
  const parts = unique(list(d.parts,2,12,part),v=>v.code);
  requireThat(parts.some(v=>v.kind==='body'),'pattern-body','版型须包含衣身',400);
  const groups = new Map<string,string>();
  for (const p of parts) {
    if (!p.shadeGroup) continue;
    const used = groups.get(p.shadeGroup);
    requireThat(used===undefined || used===p.clothClass,'shade-class','同色组须使用同一面料类别',400);
    groups.set(p.shadeGroup,p.clothClass);
  }
  return store.insert('patterns',{
    id,family,revision,parts,
    currency:currency(d.currency),
    labour:number(d.labour,'工费',0,10000000),
    depositBps:number(d.depositBps,'定金比例',0,10000),
    fittings:number(d.fittings,'试身轮数',1,4),
    preparationMinutes:number(d.preparationMinutes,'试身准备分钟',1,180),
    collectionMinutes:number(d.collectionMinutes,'取衣分钟',5,120),
    buildMinutes:number(d.buildMinutes,'预计制作分钟',30,10080),
    maxGarments:number(d.maxGarments,'件数上限',1,5),
    retired:false
  },family);
}

export function retirePattern(store: Ledger, ctx: Context, raw: unknown) {
  role(ctx.actor,'manager');
  const d = object(raw,['id','reason']);
  const row = store.get('patterns',key(d.id,'版型'));
  const reason = maybeText(d.reason,'停用说明');
  requireThat(reason && !row.retired,'pattern-state','须说明未停用版型的停用原因');
  return {pattern:store.update('patterns',{...row,retired:true}),reason};
}

export function deriveNeeds(profile: Profile, pattern: Pattern) {
  return pattern.parts.map(p=>{
    const measurement = profile.dimensions[p.axis];
    requireThat(measurement>=p.minimum && measurement<=p.maximum,
      'fit-envelope','尺寸不适合版型部件：'+p.code,422);
    const growth = Math.ceil((measurement-p.minimum)/p.increment);
    return {
      part:p.code,
      kind:p.kind,
      clothClass:p.clothClass,
      shadeGroup:p.shadeGroup,
      length:p.baseLength+p.allowance+growth*p.increment,
      measurement
    };
  });
}

export function profileHistory(store: Ledger, customer: string) {
  const rows = profiles(store,customer);
  const prior = new Set(rows.flatMap(v=>v.previous ? [v.previous] : []));
  return rows.map(row=>({...row,latest:!prior.has(row.id)}));
}

export function patternHistory(store: Ledger, family: string) {
  return store.list('patterns',family).sort((a,b)=>b.revision-a.revision).map(p=>({
    id:p.id,
    family:p.family,
    revision:p.revision,
    currency:p.currency,
    retired:p.retired,
    parts:p.parts.map(x=>({code:x.code,kind:x.kind,axis:x.axis,range:[x.minimum,x.maximum]}))
  }));
}
