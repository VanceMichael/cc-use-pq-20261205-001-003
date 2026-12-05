import type {Appointment} from '../model.js';
import type {Ledger} from '../ledger.js';
import {requireThat} from '../input.js';

function clipped(from:number,to:number,lower:number,upper:number) {
  return Math.max(0,Math.min(to,upper)-Math.max(from,lower));
}

function interval(row:Appointment,at:number): [number,number] | null {
  if (row.arrivedAt===null) return null;
  const stop=row.completedAt??at;
  return [row.arrivedAt,Math.max(stop,row.arrivedAt)];
}

export function utilisation(store:Ledger,location:string,from:number,until:number,at:number) {
  requireThat(from<until&&until-from<=14*86400,'usage-range','查询区间须非空且不超过两周',400);
  const byBay=new Map<string,Appointment[]>();
  const byPerson=new Map<string,Appointment[]>();
  const bays=store.list('bays',location);
  const ids=new Set(bays.map(x=>x.id));
  for (const row of store.list('appointments')) {
    if (!ids.has(row.bay)) continue;
    const visit=interval(row,at);
    if (!clipped(row.starts,row.ends,from,until)&&(!visit||!clipped(...visit,from,until))) continue;
    const inRoom=byBay.get(row.bay)??[];
    const byStaff=byPerson.get(row.person)??[];
    inRoom.push(row);
    byStaff.push(row);
    byBay.set(row.bay,inRoom);
    byPerson.set(row.person,byStaff);
  }
  const summarize=(appointments:Appointment[])=>{
    let scheduled=0;
    let occupied=0;
    let early=0;
    let late=0;
    let missed=0;
    let cancelled=0;
    for (const row of appointments) {
      if (row.state==='cancelled') {
        cancelled++;
        continue;
      }
      scheduled+=clipped(row.starts,row.ends,from,until);
      if (row.state==='missed') missed++;
      const visit=interval(row,at);
      if (!visit) continue;
      occupied+=clipped(...visit,from,until);
      early+=clipped(visit[0],Math.min(visit[1],row.starts),from,until);
      late+=clipped(Math.max(visit[0],row.ends),visit[1],from,until);
    }
    return {scheduled,occupied,early,late,missed,cancelled,visits:appointments.length};
  };
  return {
    location,from,until,observedAt:at,
    rooms:bays.map(bay=>({
      bay:bay.id,
      open:clipped(bay.opens,bay.closes,from,until),
      currentPaused:bay.paused,
      ...summarize(byBay.get(bay.id)??[])
    })),
    people:[...byPerson].sort(([a],[b])=>a.localeCompare(b)).map(([person,visits])=>{
      const available=store.list('shifts',person).filter(s=>s.location===location)
        .reduce((n,s)=>n+clipped(s.starts,s.ends,from,until),0);
      return {person,available,...summarize(visits)};
    })
  };
}
