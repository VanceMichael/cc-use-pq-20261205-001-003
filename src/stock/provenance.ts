import type {Ledger} from '../ledger.js';
import type {Order, Piece, Roll, Transfer} from '../model.js';
import {livePieces, normalize, pieceCost, usablePiece} from './intervals.js';
import {overlap} from '../input.js';
import {shopPieces} from './transfer.js';

function contacts(roll:Roll,piece:Piece) {
  return roll.blocks.filter(b=>overlap(b.start,b.end,piece.start,piece.end)).map(b=>({
    start:Math.max(b.start,piece.start),
    end:Math.min(b.end,piece.end),
    reason:b.reason
  }));
}

function disposition(piece:Piece, at:number, state:string, expires:number) {
  if (piece.state==='held'&&(state!=='offered'||expires<=at)) return 'released';
  return piece.state;
}

// Where a borrowed piece stands physically: the sending shop still holds it
// until the receiving shop signs, and a refused segment goes back.
function segmentsOf(transfer:Transfer, piece:Piece) {
  const hit=transfer.segments.find(x=>overlap(x.start,x.end,piece.start,piece.end));
  if (transfer.state==='cancelled') return 'cancelled';
  if (!hit) return 'in-transit';
  if (hit.state==='received') return 'received';
  if (hit.state==='refused') return 'refused';
  return transfer.state==='requested'?'locked':'in-transit';
}

export function clothExposure(store:Ledger,order:Order,at:number) {
  const quotes=store.list('quotes',order.id);
  const map=new Map<string,{roll:Roll;pieces:Piece[]}>();
  for (const q of quotes) {
    for (const id of q.pieces) {
      const piece=store.get('pieces',id);
      const roll=store.get('rolls',piece.roll);
      const row=map.get(roll.id)??{roll,pieces:[]};
      row.pieces.push(piece);
      map.set(roll.id,row);
    }
  }
  const details=[...map.values()].sort((a,b)=>a.roll.id.localeCompare(b.roll.id)).map(({roll,pieces})=>{
    const booked=pieces.map(piece=>{
      const quote=store.get('quotes',piece.quote);
      const state=disposition(piece,at,quote.state,quote.expires);
      return {
        quote:quote.id,
        frozenPrice:piece.unitPrice,
        part:piece.part,
        garment:piece.garment,
        state,
        cutAt:piece.cutAt,
        from:piece.start,
        to:piece.end,
        total:pieceCost(piece),
        via:piece.via,
        arrival:piece.via?segmentsOf(store.get('transfers',piece.via),piece):null,
        defectOverlap:contacts(roll,piece),
        currentCanCut:state==='reserved'&&usablePiece(store,piece)
      };
    });
    return {
      roll:roll.id,
      shade:roll.shade,
      clothClass:roll.clothClass,
      checkedAt:roll.checkedAt,
      state:roll.state,
      items:booked.sort((a,b)=>a.from-b.from||a.to-b.to)
    };
  });
  return {order:order.id,scope:order.location,activeQuote:order.quote,rolls:details};
}

// Each shop assesses the physical cloth it owns: its own rolls plus segments
// received through a transfer. Pieces still in transit are not listed here.
export function batchClothAssessment(store:Ledger,location:string,shade:string,at:number) {
  const rolls=store.list('rolls').filter(roll=>roll.shade===shade&&
    (roll.location===location||store.list('transfers').some(t=>
      t.roll===roll.id&&t.to===location&&t.state!=='cancelled')));
  const assigned=rolls.flatMap(roll=>shopPieces(store,roll.id,location,at).map(piece=>{
    const quote=store.get('quotes',piece.quote);
    const order=store.get('orders',quote.order);
    const defects=contacts(roll,piece);
    const transfer=piece.via?store.get('transfers',piece.via):null;
    const arrived=!transfer||transfer.segments.some(x=>x.state==='received'&&
      overlap(x.start,x.end,piece.start,piece.end));
    const disputed=defects.length>0 || roll.state!=='available';
    const used=piece.state==='cut';
    const waiting=!arrived&&!used;
    return {
      roll:roll.id,
      shade:roll.shade,
      part:piece.part,
      id:piece.id,
      state:piece.state,
      order:order.id,
      orderState:order.state,
      promisedAt:order.promisedAt,
      garment:piece.garment,
      quotedLength:piece.end-piece.start,
      defectiveLength:normalize(defects).reduce((n,x)=>n+x.end-x.start,0),
      disputed,
      arrival:transfer?arrived?'received':transfer.state==='cancelled'?'cancelled':'in-transit':null,
      stage:used?'already-cut':waiting?'still-in-transit':disputed?'blocked-material':'usable'
    };
  }));
  const incidents=assigned.filter(x=>x.disputed);
  const groups=rolls.map(roll=>{
    const affected=incidents.filter(p=>p.roll===roll.id);
    return {
      roll:roll.id,
      state:roll.state,
      pendingCut:affected.filter(v=>v.stage==='blocked-material').length,
      cut:affected.filter(v=>v.stage==='already-cut').length
    };
  });
  return {
    location,shade,at,groups,assigned,
    followUp:{
      orders:[...new Set(incidents.map(x=>x.order))].sort(),
      releasedToCustomer:[...new Set(incidents.filter(x=>x.orderState==='delivered').map(x=>x.order))].sort(),
      notYetCut:incidents.filter(x=>x.stage==='blocked-material').map(x=>x.id),
      inTransit:assigned.filter(x=>x.stage==='still-in-transit').map(x=>x.id)
    }
  };
}
