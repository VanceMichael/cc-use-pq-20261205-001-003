import {mkdirSync,readFileSync} from 'node:fs';
import {dirname} from 'node:path';
import {Ledger} from './ledger.js';
import {directory,Workbench} from './http/workbench.js';
import {credentials,gateway} from './http/gateway.js';
import {number} from './input.js';

const db=process.env.ATELIER_DB??'var/atelier.sqlite';
const staffPath=process.env.ATELIER_STAFF??'examples/staff.json';
const staff=directory(JSON.parse(readFileSync(staffPath,'utf8')));
const port=number(Number(process.env.PORT??4000),'监听端口',1,65535);
mkdirSync(dirname(db),{recursive:true});
const ledger=new Ledger(db);
const work=new Workbench(ledger,staff);
const keys=credentials(work,JSON.parse(process.env.ATELIER_KEYS??'{}'));
const server=gateway(work,keys);
server.listen(port,process.env.HOST??'127.0.0.1',()=>console.log('裁衣工作台已开启，端口 '+port));
function stop() {
  server.close(()=>{
    ledger.close();
  });
}
process.once('SIGTERM',stop);
process.once('SIGINT',stop);
