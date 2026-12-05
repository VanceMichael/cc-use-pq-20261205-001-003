import {DatabaseSync} from 'node:sqlite';
import {createHash} from 'node:crypto';
import {key, number, object, requireThat, time} from './input.js';
import type {Actor, Context, Event, Tables} from './model.js';

type Bucket = keyof Tables;

interface Command {
  request: string;
  expected: number;
  action: string;
  body: unknown;
}

interface Receipt {
  revision: number;
  event: number;
  at: number;
  result: unknown;
}

export function readCommand(raw: unknown): Command {
  const d = object(raw,['request','expected','action','body']);
  return {
    request: key(d.request,'请求'),
    expected: number(d.expected,'版本',0,Number.MAX_SAFE_INTEGER-1),
    action: key(d.action,'操作'),
    body: d.body
  };
}

function canonical(v: unknown): string {
  if (Array.isArray(v)) return '[' + v.map(canonical).join(',') + ']';
  if (v !== null && typeof v === 'object') {
    return '{' + Object.entries(v).sort(([a],[b])=>a<b?-1:a>b?1:0)
      .map(([k,item])=>JSON.stringify(k)+':'+canonical(item)).join(',') + '}';
  }
  return JSON.stringify(v);
}

const hash = (v: unknown) => createHash('sha256').update(canonical(v)).digest('hex');

export class Ledger {
  private database: DatabaseSync;

  constructor(filename: string) {
    this.database = new DatabaseSync(filename);
    this.database.exec(`
      PRAGMA journal_mode=WAL;
      PRAGMA busy_timeout=4000;
      CREATE TABLE IF NOT EXISTS cursor_state (
        id INTEGER PRIMARY KEY CHECK(id=1),
        revision INTEGER NOT NULL,
        clock INTEGER NOT NULL
      ) STRICT;
      INSERT OR IGNORE INTO cursor_state VALUES (1,0,0);
      CREATE TABLE IF NOT EXISTS documents (
        bucket TEXT NOT NULL,
        id TEXT NOT NULL,
        scope TEXT NOT NULL,
        payload TEXT NOT NULL CHECK(json_valid(payload)),
        PRIMARY KEY(bucket,id)
      ) STRICT;
      CREATE INDEX IF NOT EXISTS documents_scope ON documents(bucket,scope,id);
      CREATE TABLE IF NOT EXISTS receipts (
        actor TEXT NOT NULL,
        request TEXT NOT NULL,
        digest TEXT NOT NULL,
        payload TEXT NOT NULL,
        PRIMARY KEY(actor,request)
      ) STRICT;
      CREATE TABLE IF NOT EXISTS events (
        sequence INTEGER PRIMARY KEY,
        revision INTEGER NOT NULL UNIQUE,
        subject TEXT NOT NULL,
        action TEXT NOT NULL,
        actor TEXT NOT NULL,
        clock INTEGER NOT NULL,
        payload TEXT NOT NULL
      ) STRICT;
      CREATE INDEX IF NOT EXISTS events_subject ON events(subject,sequence);
    `);
  }

  close() {
    this.database.close();
  }

  clock() {
    return this.database.prepare('SELECT revision,clock FROM cursor_state WHERE id=1')
      .get() as {revision:number;clock:number};
  }

  find<B extends Bucket>(bucket: B, id: string): Tables[B] | null {
    const row = this.database.prepare('SELECT payload FROM documents WHERE bucket=? AND id=?')
      .get(bucket,id);
    return row ? JSON.parse(String(row.payload)) as Tables[B] : null;
  }

  get<B extends Bucket>(bucket: B, id: string): Tables[B] {
    const row = this.find(bucket,id);
    requireThat(row,'unknown','找不到登记对象：'+id,404);
    return row;
  }

  list<B extends Bucket>(bucket: B, scope?: string): Tables[B][] {
    const rows = scope === undefined
      ? this.database.prepare('SELECT payload FROM documents WHERE bucket=? ORDER BY id').all(bucket)
      : this.database.prepare('SELECT payload FROM documents WHERE bucket=? AND scope=? ORDER BY id').all(bucket,scope);
    return rows.map(r=>JSON.parse(String(r.payload)) as Tables[B]);
  }

  insert<B extends Bucket>(bucket: B, row: Tables[B], scope: string) {
    requireThat(!this.find(bucket,row.id),'duplicate','编号已用：'+row.id);
    this.database.prepare('INSERT INTO documents VALUES(?,?,?,?)')
      .run(bucket,row.id,scope,JSON.stringify(row));
    return row;
  }

  update<B extends Bucket>(bucket: B, row: Tables[B]) {
    const result = this.database.prepare('UPDATE documents SET payload=? WHERE bucket=? AND id=?')
      .run(JSON.stringify(row),bucket,row.id);
    requireThat(result.changes===1,'unknown','找不到待更新对象：'+row.id,404);
    return row;
  }

  snapshot<T>(query: () => T): T {
    this.database.exec('BEGIN');
    try {
      const value = query();
      this.database.exec('COMMIT');
      return value;
    } catch (error) {
      this.database.exec('ROLLBACK');
      throw error;
    }
  }

  execute(actor: Actor, command: Command, at: number,
          decide: (ctx: Context, action: string, body: unknown) => {subject:string; result:unknown; audit?:unknown}): Receipt {
    const signature = hash(command);
    this.database.exec('BEGIN IMMEDIATE');
    try {
      const prior = this.database.prepare('SELECT digest,payload FROM receipts WHERE actor=? AND request=?')
        .get(actor.id,command.request);
      if (prior) {
        requireThat(prior.digest===signature,'request-reuse','同一请求编号已用于不同内容');
        const receipt = JSON.parse(String(prior.payload)) as Receipt;
        this.database.exec('COMMIT');
        return receipt;
      }
      const current = this.clock();
      requireThat(command.expected===current.revision,'stale','读取最新工作台修订后重试');
      const receivedAt = time(at,'接收时间');
      requireThat(receivedAt>=current.clock,'clock','接收时钟倒退');
      const ctx = {actor,at:receivedAt,request:command.request};
      const decision = decide(ctx,command.action,command.body);
      const revision = current.revision+1;
      const event = this.database.prepare(
        'INSERT INTO events(revision,subject,action,actor,clock,payload) VALUES(?,?,?,?,?,?)'
      ).run(revision,decision.subject,command.action,actor.id,receivedAt,JSON.stringify(decision.audit??null));
      const receipt = {revision,event:Number(event.lastInsertRowid),at:receivedAt,result:decision.result};
      this.database.prepare('UPDATE cursor_state SET revision=?,clock=? WHERE id=1').run(revision,receivedAt);
      this.database.prepare('INSERT INTO receipts VALUES(?,?,?,?)')
        .run(actor.id,command.request,signature,JSON.stringify(receipt));
      this.database.exec('COMMIT');
      return receipt;
    } catch (error) {
      this.database.exec('ROLLBACK');
      throw error;
    }
  }

  history(subject: string, after: number, pageSize: number): {items:Event[];cursor:number;more:boolean} {
    const rows = this.database.prepare('SELECT * FROM events WHERE subject=? AND sequence>? ORDER BY sequence LIMIT ?')
      .all(subject,after,pageSize+1);
    const items = rows.slice(0,pageSize).map(row=>({
      sequence:Number(row.sequence),
      revision:Number(row.revision),
      subject:String(row.subject),
      action:String(row.action),
      by:String(row.actor),
      at:Number(row.clock),
      data:JSON.parse(String(row.payload)) as unknown
    }));
    return {items,cursor:items.at(-1)?.sequence??after,more:rows.length>pageSize};
  }
}
