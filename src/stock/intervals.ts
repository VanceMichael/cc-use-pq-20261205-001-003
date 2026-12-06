import type {Context, Need, Piece, Roll} from '../model.js';
import type {Ledger} from '../ledger.js';
import {atLocation, key, list, number, object, overlap, requireThat, role, text} from '../input.js';

type Range = {start:number;end:number};

export function normalize(ranges: readonly Range[]) {
  const merged: Range[] = [];
  for (const item of [...ranges].sort((a,b)=>a.start-b.start || a.end-b.end)) {
    const last = merged.at(-1);
    if (!last || item.start>last.end) {
      merged.push({...item});
      continue;
    }
    last.end=Math.max(last.end,item.end);
  }
  return merged;
}

export function freeRanges(length: number, taken: Range[]) {
  const free: Range[]=[];
  let edge=0;
  for (const row of normalize(taken)) {
    if (edge<row.start) free.push({start:edge,end:row.start});
    edge=Math.max(edge,row.end);
  }
  if (edge<length) free.push({start:edge,end:length});
  return free;
}

function block(raw: unknown, length: number) {
  const d=object(raw,['start','end','reason']);
  const start=number(d.start,'疵点起点',0,length-1);
  return {
    start,
    end:number(d.end,'疵点终点',start+1,length),
    reason:text(d.reason,'疵点说明')
  };
}

export function registerRoll(store: Ledger, ctx: Context, raw: unknown) {
  role(ctx.actor,'stock','manager');
  const d=object(raw,['id','location','clothClass','shade','unitPrice','length'],['blocks']);
  const location=key(d.location,'门店');
  atLocation(ctx.actor,location);
  const length=number(d.length,'总长度毫米',150,200000);
  const roll: Roll={
    id:key(d.id,'卷号'),
    location,
    clothClass:key(d.clothClass,'面料'),
    shade:key(d.shade,'色批'),
    unitPrice:number(d.unitPrice,'每米分',1,10000000),
    length,
    blocks:list(d.blocks??[],0,40,r=>block(r,length)),
    checkedAt:ctx.at,
    state:'available'
  };
  return store.insert('rolls',roll,location);
}

export function livePieces(store: Ledger, roll: string, at: number, ignoreQuote?: string) {
  return store.list('pieces',roll).filter(piece=>{
    if (piece.quote===ignoreQuote || piece.state==='released') return false;
    if (piece.state!=='held' && piece.state!=='expected') return true;
    const quote=store.get('quotes',piece.quote);
    return quote.state==='offered' && quote.expires>at;
  });
}

// A piece that has not physically arrived cannot be cut. In-transit and
// expected segments are reviewable, but a borrowed piece counts only after the
// receiving shop signed for the segment that covers it.
export function usablePiece(store: Ledger, piece: Piece) {
  const roll=store.get('rolls',piece.roll);
  if (roll.state!=='available') return false;
  if (roll.blocks.some(x=>overlap(x.start,x.end,piece.start,piece.end))) return false;
  if (piece.via===null) return true;
  const transfer=store.get('transfers',piece.via);
  const quote=store.get('quotes',piece.quote);
  return transfer.to===quote.location && transfer.segments.some(segment=>
    segment.state==='received' && overlap(segment.start,segment.end,piece.start,piece.end));
}

export function noteDefect(store: Ledger, ctx: Context, raw: unknown) {
  role(ctx.actor,'stock','manager');
  const d=object(raw,['roll','start','end','reason']);
  const roll=store.get('rolls',key(d.roll,'卷号'));
  const seenAt=store.list('transfers').some(t=>t.roll===roll.id&&t.to===ctx.actor.location&&t.state!=='cancelled');
  requireThat(ctx.actor.role==='manager'||ctx.actor.location===roll.location||seenAt,
    'location','当前人员不属于这个门店',403);
  requireThat(roll.state!=='retired','roll-state','已退库卷不能重检');
  const found=block({start:d.start,end:d.end,reason:d.reason},roll.length);
  const impacted=livePieces(store,roll.id,ctx.at).filter(p=>p.state!=='cut' && overlap(p.start,p.end,found.start,found.end));
  const updated=store.update('rolls',{...roll,checkedAt:ctx.at,blocks:[...roll.blocks,found]});
  return {roll:updated,affected:impacted.map(p=>({piece:p.id,quote:p.quote,state:p.state}))};
}

export function setRollHold(store: Ledger, ctx: Context, raw: unknown) {
  role(ctx.actor,'stock','manager');
  const d=object(raw,['roll','hold','reason']);
  const roll=store.get('rolls',key(d.roll,'卷号'));
  atLocation(ctx.actor,roll.location);
  requireThat(typeof d.hold==='boolean','hold','隔离标记须为布尔值',400);
  const reason=text(d.reason,'隔离或复放情况');
  requireThat(roll.state!=='retired','roll-state','退库材料不能复放');
  const held=d.hold;
  requireThat((roll.state==='hold')!==held,'roll-state','面料已处于指定状态');
  const row: Roll={...roll,state:held?'hold':'available',checkedAt:ctx.at};
  return {roll:store.update('rolls',row),reason};
}

export function retireRoll(store: Ledger, ctx: Context, raw: unknown) {
  role(ctx.actor,'stock','manager');
  const d=object(raw,['roll','reason']);
  const roll=store.get('rolls',key(d.roll,'卷号'));
  atLocation(ctx.actor,roll.location);
  requireThat(roll.state!=='retired','roll-state','已退库');
  requireThat(livePieces(store,roll.id,ctx.at).every(p=>p.state==='cut'),
    'roll-committed','卷上仍有未履行占料');
  return {roll:store.update('rolls',{...roll,state:'retired',checkedAt:ctx.at}),reason:text(d.reason,'退库说明')};
}

interface Demand {
  garment:number;
  item:Need;
}

interface Bin {
  roll:Roll;
  free:Range[];
}

export interface LayoutBin extends Bin {
  arrival?: 'held' | 'expected';
  via?: string;
}

function candidateFits(bins: LayoutBin[], demand: Demand, shade: string | undefined) {
  return bins.flatMap(bin=>{
    if (bin.roll.clothClass!==demand.item.clothClass || (shade && bin.roll.shade!==shade)) return [];
    return bin.free.filter(v=>v.end-v.start>=demand.item.length).map(range=>({bin,range}));
  }).sort((a,b)=>a.bin.roll.unitPrice-b.bin.roll.unitPrice ||
      (a.range.end-a.range.start)-(b.range.end-b.range.start) ||
      a.bin.roll.id.localeCompare(b.bin.roll.id) || a.range.start-b.range.start);
}

// Segments promised to another shop cannot be spent twice: until the receiving
// shop refuses them they stay excluded from the sending shop's layout. Removing
// a request or refusing a segment returns the cloth to the sending shop.
export function transferReservations(store: Ledger, roll: string, except?: string) {
  return store.list('transfers').filter(t=>t.roll===roll&&t.state!=='cancelled'&&t.id!==except)
    .flatMap(t=>t.segments.filter(s=>s.state!=='refused').map(s=>({start:s.start,end:s.end})));
}

export function layout(bins: LayoutBin[], quote: string, quantity: number, needs: Need[]) {
  const demands: Demand[]=Array.from({length:quantity},(_,n)=>needs.map(item=>({garment:n+1,item}))).flat();
  demands.sort((a,b)=>b.item.length-a.item.length || a.garment-b.garment || a.item.part.localeCompare(b.item.part));
  const shading=new Map<string,string>();
  const picked: Piece[]=[];
  // Constrain the search. Running out of the work allowance is different from
  // proving that no contiguous, shade-compatible layout exists.
  let branches=0;
  function place(index: number): boolean {
    if (index===demands.length) return true;
    const demand=demands[index];
    const group=demand.item.shadeGroup ? demand.garment+':'+demand.item.shadeGroup : null;
    for (const {bin,range} of candidateFits(bins,demand,group ? shading.get(group) : undefined)) {
      requireThat(++branches<=50000,'stock-search-limit','候选过多，可缩小面料范围后重新报价',422);
      const old=bin.free;
      const end=range.start+demand.item.length;
      bin.free=old.flatMap(r=>r!==range ? [r] : end<r.end ? [{start:end,end:r.end}] : []);
      const assigned=group!==null && !shading.has(group);
      if (assigned && group) shading.set(group,bin.roll.shade);
      picked.push({
        id:quote+':'+demand.garment+':'+demand.item.part,
        quote,
        garment:demand.garment,
        part:demand.item.part,
        roll:bin.roll.id,
        start:range.start,
        end,
        unitPrice:bin.roll.unitPrice,
        state:bin.arrival??'held',
        via:bin.via??null,
        cutAt:null
      });
      if (place(index+1)) return true;
      picked.pop();
      if (assigned && group) shading.delete(group);
      bin.free=old;
    }
    return false;
  }
  requireThat(place(0),'stock-short','没有满足连贯长度、颜色与门店约束的用料组合');
  return picked;
}

export function pieceCost(piece: Piece) {
  return Math.ceil((piece.end-piece.start)*piece.unitPrice/1000);
}
