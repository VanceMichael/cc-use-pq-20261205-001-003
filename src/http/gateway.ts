import {createHash,timingSafeEqual} from 'node:crypto';
import {createServer,type IncomingMessage,type ServerResponse} from 'node:http';
import type {Actor} from '../model.js';
import {Fault, key, requireThat} from '../input.js';
import type {Workbench} from './workbench.js';

const limit=64*1024;

const digest = (value:string) => createHash('sha256').update(value).digest();

export function credentials(work:Workbench,raw:unknown) {
  requireThat(raw && typeof raw==='object' && !Array.isArray(raw),'keys','应以对象配置值守密钥');
  const entries=new Map<string,Buffer>();
  const distinct=new Set<string>();
  for (const [id,token] of Object.entries(raw)) {
    requireThat(work.staff.has(id),'keys','密钥人员未登记');
    requireThat(typeof token==='string'&&token.length>=24&&token.length<=250&&!/\s/.test(token),
      'keys','值守密钥应为 24 到 250 字符且无空格');
    requireThat(!distinct.has(token),'keys','每人必须使用独立密钥');
    distinct.add(token);
    entries.set(id,digest(token));
  }
  return entries;
}

function authenticate(req:IncomingMessage,work:Workbench,keys:ReadonlyMap<string,Buffer>):Actor {
  const id=key(req.headers['x-atelier-actor']??'missing','值守身份');
  const authorization=typeof req.headers.authorization==='string'?req.headers.authorization:'';
  const token=authorization.startsWith('Bearer ')?authorization.slice(7):'';
  const actor=work.staff.get(id);
  const stored=keys.get(id);
  requireThat(actor && stored && token && timingSafeEqual(stored,digest(token)),
    'auth','值守凭据缺失或不匹配',401);
  return actor;
}

function send(res:ServerResponse,status:number,result:unknown) {
  const payload=JSON.stringify(result);
  res.writeHead(status,{
    'Content-Type':'application/json; charset=utf-8',
    'Cache-Control':'no-store',
    'X-Content-Type-Options':'nosniff',
    'Content-Length':String(Buffer.byteLength(payload))
  });
  res.end(payload);
}

async function body(req:IncomingMessage) {
  requireThat(/^application\/json(?:\s*;|$)/i.test(String(req.headers['content-type']??'')),
    'content-type','命令须使用 JSON',415);
  const declared=req.headers['content-length'];
  if (declared) requireThat(Number(declared)<=limit,'body-size','命令体超过上限',413);
  const parts:Buffer[]=[];
  let size=0;
  for await(const value of req.iterator({destroyOnReturn:false})) {
    const chunk=Buffer.isBuffer(value)?value:Buffer.from(value);
    size+=chunk.length;
    requireThat(size<=limit,'body-size','命令体超过上限',413);
    parts.push(chunk);
  }
  try {
    return JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(Buffer.concat(parts))) as unknown;
  } catch {
    throw new Fault('json','JSON 格式或编码无效',400);
  }
}

function routeParts(path:string) {
  try {
    return path.split('/').slice(2).map(v=>decodeURIComponent(v));
  } catch {
    throw new Fault('path','路径编码无效',400);
  }
}

export function gateway(work:Workbench,keys:ReadonlyMap<string,Buffer>,clock=()=>Math.floor(Date.now()/1000)) {
  const server=createServer(async(req,res)=>{
    try {
      const url=new URL(req.url??'/','http://localhost');
      const path=url.pathname;
      if (req.method==='GET' && path==='/health') {
        send(res,200,{ok:true,...work.ledger.clock()});
        return;
      }
      requireThat(path.startsWith('/v1/'),'path','找不到接口',404);
      const actor=authenticate(req,work,keys);
      if (path==='/v1/commands'&&req.method==='POST') {
        const raw=await body(req);
        const receipt=work.perform(actor,raw,clock());
        send(res,200,{ok:true,...receipt});
        return;
      }
      requireThat(req.method==='GET'&&path!=='/v1/commands','method','该接口不支持此方法',405);
      const data=work.get(actor,routeParts(path),url.searchParams,clock());
      send(res,200,{ok:true,result:data});
    } catch(error) {
      if (error instanceof Fault) {
        send(res,error.status,{ok:false,error:error.code,message:error.message});
      } else {
        console.error(error instanceof Error?error.name:'InternalError');
        send(res,500,{ok:false,error:'internal',message:'操作未保存'});
      }
    }
  });
  server.requestTimeout=12000;
  server.headersTimeout=6000;
  return server;
}
