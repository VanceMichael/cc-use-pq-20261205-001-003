import type {Context, Need, Piece, Roll, Transfer, TransferSegment, TransferSegmentState} from '../model.js';
import type {Ledger} from '../ledger.js';
import {atLocation, key, list, number, object, overlap, requireThat, role, text, time, unique} from '../input.js';
import {freeRanges, layout, livePieces, normalize, transferReservations, type LayoutBin} from './intervals.js';

type Segment = {start:number;end:number};

const transfersForPiece = (store:Ledger, piece:Piece) =>
  piece.via ? store.get('transfers',piece.via) : null;

export function segmentReceived(transfer:Transfer, piece:Piece) {
  return transfer.segments.some(s=>
    s.state==='received' && overlap(s.start,s.end,piece.start,piece.end));
}

export function segmentRefused(transfer:Transfer, piece:Piece) {
  return transfer.segments.some(s=>
    s.state==='refused' && overlap(s.start,s.end,piece.start,piece.end));
}

// Pieces a shop may inspect on a roll: its own physical material and material
// that actually arrived through a transfer to this shop. In-transit pieces are
// listed by the sending shop only through transfersView.
export function shopPieces(store:Ledger, roll:string, location:string, at:number) {
  return livePieces(store,roll,at).filter(piece=>{
    const transfer=transfersForPiece(store,piece);
    if (!transfer) return store.get('rolls',piece.roll).location===location;
    return transfer.to===location;
  });
}

function rejectPhysical(store:Ledger, roll:Roll, ranges:Segment[], at:number, note:string) {
  const physical=livePieces(store,roll.id,at).filter(p=>p.via===null);
  for (const range of ranges) {
    requireThat(!physical.some(p=>overlap(p.start,p.end,range.start,range.end)),
      'transfer-conflict',note+'：'+range.start+'-'+range.end,409);
    requireThat(!roll.blocks.some(b=>overlap(b.start,b.end,range.start,range.end)),
      'transfer-defect','调拨布段覆盖已登记疵点',409);
  }
}

function readSegments(raw:unknown, length:number) {
  const rows=unique(list(raw,1,40,v=>{
    const d=object(v,['start','end'],['reason']);
    const start=number(d.start,'布段起点',0,length-1);
    return {start,end:number(d.end,'布段终点',start+1,length),
      reason:d.reason===undefined||d.reason===null?null:text(d.reason,'布段说明')};
  }),v=>String(v.start)+':'+String(v.end));
  for (let i=1;i<rows.length;i++) {
    requireThat(rows[i].start>=rows[i-1].end,'transfer-overlap','调拨布段须互不重叠且顺序排列',400);
  }
  return rows.map(v=>({
    start:v.start,end:v.end,state:'locked' as TransferSegmentState,
    receivedAt:null,reason:v.reason,evidence:null
  }));
}

export function requestTransfer(store:Ledger, ctx:Context, raw:unknown) {
  role(ctx.actor,'stock','desk','manager');
  const d=object(raw,['id','roll','to','segments','expectedAt'],['note']);
  const roll=store.get('rolls',key(d.roll,'卷号'));
  atLocation(ctx.actor,roll.location);
  requireThat(roll.state==='available','roll-state','只有可用卷可以登记调拨');
  const to=key(d.to,'接收门店');
  requireThat(to!==roll.location,'transfer-location','调拨目标须是另一门店',422);
  const expectedAt=time(d.expectedAt,'预计到货时间');
  requireThat(expectedAt>=ctx.at,'transfer-clock','预计到货不能早于登记时间',400);
  const segments=readSegments(d.segments,roll.length);
  rejectPhysical(store,roll,segments,ctx.at,'本店实物或已切下的布段不能调拨');
  const pending=store.list('transfers').filter(t=>t.roll===roll.id &&
    (t.state==='requested'||t.state==='in-transit'||t.state==='partial'));
  for (const other of pending) {
    requireThat(!other.segments.some(s=>s.state!=='refused'&&
      segments.some(r=>overlap(s.start,s.end,r.start,r.end))),
      'transfer-conflict','该布段已由另一调拨请求锁定');
  }
  const transfer:Transfer={
    id:key(d.id,'调拨单'),roll:roll.id,from:roll.location,to,segments,state:'requested',
    expectedAt,requestedAt:ctx.at,dispatchedAt:null,receivedAt:null,
    note:d.note===undefined||d.note===null?null:text(d.note,'调拨说明'),by:ctx.actor.id
  };
  store.insert('transfers',transfer,roll.location);
  return {transfer,segments:segments.map(s=>({start:s.start,end:s.end}))};
}

export function dispatchTransfer(store:Ledger, ctx:Context, raw:unknown) {
  role(ctx.actor,'stock','manager');
  const d=object(raw,['transfer']);
  const transfer=store.get('transfers',key(d.transfer,'调拨单'));
  atLocation(ctx.actor,transfer.from);
  requireThat(transfer.state==='requested','transfer-state','该调拨已发运或已撤回');
  const roll=store.get('rolls',transfer.roll);
  rejectPhysical(store,roll,transfer.segments,ctx.at,'发运前本店已把布段用掉');
  // A quote that merely reserved this cloth may still name the whole order in
  // the customer's eyes; the sending shop must withdraw it before loading.
  const quoted=livePieces(store,roll.id,ctx.at).filter(p=>p.via===null&&
    (p.state==='held'||p.state==='reserved')&&
    transfer.segments.some(s=>overlap(s.start,s.end,p.start,p.end)));
  requireThat(!quoted.length,'transfer-committed','发运布段已留作本店报价或订单，须先撤回或另报',409);
  return store.update('transfers',{...transfer,state:'in-transit',dispatchedAt:ctx.at,by:ctx.actor.id});
}

// Withdrawing a request returns the segments to this shop and releases any
// expectation the other shop built on it. It never rewrites an existing order.
export function cancelTransfer(store:Ledger, ctx:Context, raw:unknown) {
  role(ctx.actor,'stock','desk','manager');
  const d=object(raw,['transfer','reason']);
  const transfer=store.get('transfers',key(d.transfer,'调拨单'));
  atLocation(ctx.actor,transfer.from);
  requireThat(transfer.state==='requested','transfer-state','只有尚未发运的调拨可以撤回');
  const released:string[]=[];
  for (const piece of store.list('pieces',transfer.roll).filter(p=>p.via===transfer.id)) {
    if (piece.state==='expected'||piece.state==='held') {
      released.push(piece.id);
      store.update('pieces',{...piece,state:'released'});
    }
  }
  return {transfer:store.update('transfers',{...transfer,state:'cancelled'}),
    released,reason:text(d.reason,'撤回依据')};
}

interface Arrival {
  start:number;
  end:number;
  state:'received'|'refused';
  reason:string|null;
  evidence:string|null;
}

function readArrivals(raw:unknown, transfer:Transfer) {
  const limit=Math.max(...transfer.segments.map(s=>s.end));
  return unique(list(raw,1,40,(v):Arrival=>{
    const d=object(v,['start','end','state'],['reason','evidence']);
    const start=number(d.start,'到货布段起点',0,limit-1);
    const end=number(d.end,'到货布段终点',start+1,limit);
    const hit=transfer.segments.find(s=>s.start===start&&s.end===end);
    requireThat(hit,'transfer-receipt','到货布段不在本次调拨范围内',422);
    const rawState=d.state;
    requireThat(rawState==='received'||rawState==='refused',
      'transfer-receipt','签收只能登记接到或拒领',400);
    const state: 'received'|'refused' = rawState;
    const reason=d.reason===undefined||d.reason===null?null:text(d.reason,'到货说明');
    const evidence=d.evidence===undefined||d.evidence===null?null:key(d.evidence,'到货证据');
    requireThat(state==='received' ? Boolean(evidence) : Boolean(reason),'transfer-evidence',
      state==='received'?'接到布段须登记到货证据':'拒领布段须说明现场情况',422);
    return {start,end,state,reason,evidence};
  }),v=>String(v.start)+':'+String(v.end));
}

export function receiveTransfer(store:Ledger, ctx:Context, raw:unknown) {
  role(ctx.actor,'stock','manager');
  const d=object(raw,['transfer','arrivals'],['expectedAt','note','retry']);
  requireThat(d.retry===undefined||typeof d.retry==='boolean','retry','重试标记须为布尔值',400);
  const transfer=store.get('transfers',key(d.transfer,'调拨单'));
  atLocation(ctx.actor,transfer.to);
  requireThat(transfer.state!=='requested'&&transfer.state!=='cancelled',
    'transfer-state','只有已发运的调拨可以签收');
  const desired=readArrivals(d.arrivals,transfer);
  for (const arrival of desired) {
    const hit=transfer.segments.find(s=>s.start===arrival.start&&s.end===arrival.end)!;
    requireThat(hit.state==='locked'||hit.state==='in-transit'||hit.state===arrival.state,
      'transfer-receipt','该布段已按不同结果登记');
  }
  // Repeating a receipt with the same outcome is safe; changing an already
  // signed result is not a correction but a new dispute.

  if (!desired.length) requireThat(transfer.state==='received','transfer-receipt','没有可核对的到货布段',400);
  let expectedAt=transfer.expectedAt;
  if (d.expectedAt!==undefined) {
    expectedAt=time(d.expectedAt,'更正预计到货时间');
    requireThat(expectedAt>=transfer.requestedAt,'transfer-clock','预计到货不能早于登记时间',400);
    requireThat(d.note!==undefined,'transfer-note','更正预计到货须说明原因');
  }
  const settled=new Map(desired.map(a=>[a.start+':'+a.end,a]));
  const segments=transfer.segments.map(s=>{
    const arrival=settled.get(s.start+':'+s.end);
    if (!arrival) return s;
    if (s.receivedAt!==null&&s.state===arrival.state) return s;
    return {...s,state:arrival.state,receivedAt:ctx.at,
      reason:arrival.reason??s.reason,evidence:arrival.evidence??s.evidence};
  });
  const allDone=segments.every(s=>s.state==='received'||s.state==='refused');
  const anyReceived=segments.some(s=>s.state==='received');
  const state=allDone?'received':anyReceived?'partial':'in-transit';
  const updated=store.update('transfers',{
    ...transfer,segments,state,expectedAt,
    receivedAt:allDone?ctx.at:transfer.receivedAt,
    note:d.note===undefined?transfer.note:text(d.note,'调拨说明')
  });
  reconcile(store,updated,ctx.at);
  return {
    transfer:updated,
    advice:arrivalAdvice(store,transfer.to,ctx.at),
    state,
    received:segments.filter(s=>s.state==='received').map(s=>({start:s.start,end:s.end})),
    inTransit:segments.filter(s=>s.state==='in-transit'||s.state==='locked').map(s=>({start:s.start,end:s.end})),
    refused:segments.filter(s=>s.state==='refused').map(s=>({start:s.start,end:s.end,reason:s.reason}))
  };
}

// Expected quote pieces change status only when the receiving shop has actually
// looked at the cloth. Refused segments release the claim for re-quoting.
function reconcile(store:Ledger, transfer:Transfer, at:number) {
  for (const piece of store.list('pieces',transfer.roll).filter(p=>p.via===transfer.id)) {
    const quote=store.get('quotes',piece.quote);
    if (segmentReceived(transfer,piece)) {
      if (piece.state==='expected') {
        store.update('pieces',{...piece,state:quote.state==='accepted'?'reserved':'held'});
      }
    } else if (segmentRefused(transfer,piece)) {
      if (piece.state==='expected'||piece.state==='held'||piece.state==='reserved') {
        store.update('pieces',{...piece,state:'released'});
      }
    }
  }
  void at;
}

// Layout at one shop: its own rolls plus cloth already received from another
// shop. Segments still in transit may be quoted but stay marked expected.
export function allocateAt(store:Ledger, quote:string, quantity:number, needs:Need[],
                           location:string, at:number, priorQuote?:string) {
  const bins:LayoutBin[]=[];
  // Cloth currently on the sending shop's floor is not spendable here.
  for (const roll of store.list('rolls',location)) {
    if (roll.state!=='available') continue;
    bins.push({roll,free:freeRanges(roll.length,[...roll.blocks,
      ...livePieces(store,roll.id,at,priorQuote)])});
  }
  // Received cloth becomes ordinary stock here; cloth still in transit may be
  // quoted as expected so the desk can promise a deposit.
  for (const transfer of store.list('transfers')) {
    if (transfer.to!==location||['cancelled','received'].includes(transfer.state)) continue;
    const roll=store.get('rolls',transfer.roll);
    if (roll.state!=='available') continue;
    const free=freeRanges(roll.length,[...roll.blocks,
      ...livePieces(store,roll.id,at,priorQuote),
      ...transferReservations(store,roll.id,transfer.id)]);
    for (const segment of transfer.segments) {
      if (segment.state==='refused') continue;
      const clipped=free.map(r=>({start:Math.max(r.start,segment.start),
        end:Math.min(r.end,segment.end)})).filter(r=>r.end>r.start);
      if (!clipped.length) continue;
      bins.push({roll,free:clipped,arrival:segment.state==='received'?'held':'expected',
        via:transfer.id});
    }
  }
  return layout(bins,quote,quantity,needs);
}

export function transfersView(store:Ledger, location:string, at:number, roll?:string) {
  const rows=store.list('transfers').filter(t=>roll ? t.roll===roll : (t.from===location||t.to===location));
  const incoming=rows.filter(t=>t.to===location).flatMap(t=>t.segments.map(s=>({
    transfer:t.id,roll:t.roll,from:t.from,start:s.start,end:s.end,state:s.state,
    expectedAt:t.expectedAt,receivedAt:s.receivedAt
  })));
  const shape=(t:Transfer, side:'outbound'|'inbound')=>({
    id:t.id,roll:t.roll,from:t.from,to:t.to,state:t.state,side,
    expectedAt:t.expectedAt,requestedAt:t.requestedAt,dispatchedAt:t.dispatchedAt,
    receivedAt:t.receivedAt,note:t.note,
    late:t.expectedAt<=at&&!['received','cancelled'].includes(t.state),
    segments:t.segments.map(s=>({start:s.start,end:s.end,state:s.state,
      receivedAt:s.receivedAt,reason:s.reason,evidence:s.evidence}))
  });
  return {
    location,at,
    advice:arrivalAdvice(store,location,at),
    outbound:rows.filter(t=>t.from===location).map(t=>shape(t,'outbound')),
    inbound:rows.filter(t=>t.to===location).map(t=>shape(t,'inbound')),
    incoming,
    expectedOutbound:rows.filter(t=>t.from===location&&t.state!=='cancelled')
      .flatMap(t=>t.segments.filter(s=>s.state==='locked'||s.state==='in-transit')
      .map(s=>({transfer:t.id,roll:t.roll,to:t.to,start:s.start,end:s.end,state:s.state,expectedAt:t.expectedAt}))
    )
  };
}

// A roll that crossed the shop boundary is readable from the receiving shop
// too, but only the received segments are physically there.
export function stockView(store:Ledger, location:string, at:number) {
  const relevant=store.list('rolls').filter(roll=>
    roll.location===location||store.list('pieces',roll.id).some(piece=>
      piece.via!==null&&store.get('transfers',piece.via).to===location));
  return relevant.map(roll=>{
    const owned=shopPieces(store,roll.id,location,at);
    const defects=normalize(roll.blocks);
    let free;
    if (roll.location===location) {
      free=freeRanges(roll.length,[...roll.blocks,
        ...owned.filter(p=>p.via===null),
        ...transferReservations(store,roll.id)]);
    } else {
      const inbound=store.list('transfers').filter(t=>t.roll===roll.id&&t.to===location&&
        t.state!=='cancelled').flatMap(t=>t.segments.filter(s=>s.state==='received'));
      const base=freeRanges(roll.length,[...roll.blocks,...owned]);
      free=normalize(inbound).flatMap(seg=>base.map(r=>({start:Math.max(r.start,seg.start),
        end:Math.min(r.end,seg.end)}))).filter(r=>r.end>r.start);
    }
    const usable=roll.state==='available' ? free : [];
    const expected=store.list('transfers').filter(t=>t.roll===roll.id&&t.state!=='cancelled')
      .flatMap(t=>t.segments.filter(s=>s.state==='locked'||s.state==='in-transit')
      .map(s=>({start:s.start,end:s.end,transfer:t.id,direction:t.from===location?'outbound':'inbound',
        expectedAt:t.expectedAt})));
    return {
      id:roll.id,clothClass:roll.clothClass,shade:roll.shade,state:roll.state,
      location:roll.location,checkedAt:roll.checkedAt,
      atLocation:roll.location===location,
      physicalFree:free.reduce((n,v)=>n+v.end-v.start,0),
      usable:usable.reduce((n,v)=>n+v.end-v.start,0),
      largest:Math.max(0,...usable.map(x=>x.end-x.start)),
      defects,reservations:owned.map(p=>({start:p.start,end:p.end,state:p.state,quote:p.quote,via:p.via})),
      expected
    };
  });
}


// A promised order whose borrowed cloth arrived late must be surfaced to its
// own desk. The options stay descriptive: cancelling and re-quoting never
// rewrite the sending shop's order or its quote.
export function arrivalAdvice(store:Ledger, location:string, at:number) {
  const orders=store.list('orders',location).filter(order=>
    order.promisedAt!==null && order.promisedAt<=at &&
    !['delivered','cancelled'].includes(order.state));
  const stranded=store.list('orders',location).filter(order=>{
    if (!order.quote||['delivered','cancelled'].includes(order.state)) return false;
    return store.list('pieces').some(piece=>{
      if (!piece.via) return false;
      const transfer=store.get('transfers',piece.via);
      return transfer.to===location && segmentRefused(transfer,piece);
    });
  });
  const all=[...orders,...stranded.filter(o=>!orders.some(x=>x.id===o.id))];
  const rolls=store.list('rolls').filter(roll=>roll.location===location||
    store.list('pieces',roll.id).some(p=>p.via!==null&&store.get('transfers',p.via).to===location)||
    store.list('transfers').some(t=>t.roll===roll.id&&t.to===location&&t.state!=='cancelled'));
  return all.flatMap(order=>{
    if (!order.quote) return [];
    const quote=store.get('quotes',order.quote);
    const promisedAt=order.promisedAt!;
    const rows=quote.pieces.map(id=>store.get('pieces',id));
    const pieces=rows.filter(piece=>{
      if (!piece.via) return false;
      const transfer=store.get('transfers',piece.via);
      return transfer.to===location && segmentRefused(transfer,piece);
    });
    const waiting=rows.filter(piece=>{
      if (!piece.via) return false;
      const transfer=store.get('transfers',piece.via);
      if (transfer.to!==location) return false;
      return piece.state==='expected'||transfer.expectedAt<promisedAt;
    });
    if (!waiting.length&&!pieces.length) return [];
    const overdue=promisedAt<=at;
    const missing=waiting.map(p=>({piece:p.id,part:p.part,garment:p.garment,
      length:p.end-p.start,transfer:p.via}));
    const shades=new Set(quote.pieces.map(id=>store.get('rolls',store.get('pieces',id).roll).shade));
    const substitutes=rolls.filter(roll=>shades.has(roll.shade))
      .map(roll=>({roll:roll.id,shade:roll.shade,location:roll.location,
        owned:roll.location===location,
        received:store.list('transfers').filter(t=>t.roll===roll.id&&t.to===location&&t.state!=='cancelled')
          .flatMap(t=>t.segments.filter(s=>s.state==='received').map(s=>({start:s.start,end:s.end})))}))
      .filter(row=>row.owned||row.received.length);
    return [{
      order:order.id,state:order.state,quote:quote.id,promisedAt,
      lateBy:at-promisedAt,missing,released:pieces.map(p=>p.id),
      cut:order.state!=='accepted',
      options:overdue&&order.state==='accepted'?['cancel','requote-on-arrived-cloth']:['requote-on-arrived-cloth'],
      substitutes,
      note:'须由本店按顾客意见选择；不得改写来源门店的订单或报价'
    }];
  });
}
