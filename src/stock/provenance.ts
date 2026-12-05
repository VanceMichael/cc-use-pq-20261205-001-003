import type {Ledger} from '../ledger.js';
import type {Order, Piece, Roll} from '../model.js';
import {livePieces, normalize, pieceCost, usablePiece} from './intervals.js';
import {overlap} from '../input.js';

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

export function batchClothAssessment(store:Ledger,location:string,shade:string,at:number) {
  const rolls=store.list('rolls',location).filter(roll=>roll.shade===shade);
  const assigned=rolls.flatMap(roll=>livePieces(store,roll.id,at).map(piece=>{
    const quote=store.get('quotes',piece.quote);
    const order=store.get('orders',quote.order);
    const defects=contacts(roll,piece);
    const disputed=defects.length>0 || roll.state!=='available';
    const used=piece.state==='cut';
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
      stage:used?'already-cut':disputed?'blocked-material':'usable'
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
      notYetCut:incidents.filter(x=>x.stage==='blocked-material').map(x=>x.id)
    }
  };
}
