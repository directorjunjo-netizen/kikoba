const http = require('node:http');
const {DatabaseSync} = require('node:sqlite');
const {createHmac, timingSafeEqual} = require('node:crypto');
const {readFileSync} = require('node:fs');
const path = require('node:path');
const {importSms} = require('./ledger.cjs');
const key = process.env.KIKOBA_SMS_KEY;
const admin = process.env.KIKOBA_ADMIN_KEY;
if (!key || !admin || key === admin || admin.length < 24) throw Error('Set KIKOBA_SMS_KEY and a separate KIKOBA_ADMIN_KEY of at least 24 characters.');
const db = new DatabaseSync(process.env.KIKOBA_DB_PATH || path.join(__dirname, 'inbox.sqlite'));
db.exec('CREATE TABLE IF NOT EXISTS sms (seq INTEGER PRIMARY KEY, device TEXT NOT NULL, message_id TEXT NOT NULL, message TEXT NOT NULL, UNIQUE(device,message_id))');
if(!db.prepare('PRAGMA table_info(sms)').all().some(column=>column.name==='received_at')){
 db.exec('ALTER TABLE sms ADD COLUMN received_at TEXT');
}
const insert = db.prepare('INSERT OR IGNORE INTO sms(device,message_id,message,received_at) VALUES(?,?,?,?)');
const inbox = db.prepare('SELECT seq,message,received_at FROM sms WHERE seq>? ORDER BY seq LIMIT 100');
db.exec('PRAGMA journal_mode=WAL; PRAGMA busy_timeout=5000; CREATE TABLE IF NOT EXISTS ledger (id INTEGER PRIMARY KEY CHECK(id=1), revision INTEGER NOT NULL, state TEXT NOT NULL, cursor INTEGER NOT NULL)');
const readLedger=db.prepare('SELECT revision,state,cursor FROM ledger WHERE id=1');
const writeLedger=db.prepare('INSERT INTO ledger VALUES (1,?,?,?) ON CONFLICT(id) DO UPDATE SET revision=excluded.revision,state=excluded.state,cursor=excluded.cursor');
const pending=db.prepare('SELECT seq,message,received_at FROM sms WHERE seq>? ORDER BY seq');
function commit(work){
 db.exec('BEGIN IMMEDIATE');
 try{const result=work();db.exec('COMMIT');return result;}
 catch(error){db.exec('ROLLBACK');throw error;}
}
function applyPending(state,cursor){
 for(const row of pending.all(cursor)){
  importSms(state,row.message,row.received_at);
  cursor=row.seq;
 }
 return cursor;
}
function clientLedger(row){
 return row?{revision:row.revision,state:JSON.parse(row.state)}:{revision:0,state:null};
}
function validateState(state){
 return state&&Array.isArray(state.groups)&&state.groups.length>0&&state.groups.length<=500&&
 state.groups.some(group=>group?.id===state.selected)&&
 state.groups.every(group=>group&&typeof group.id==='string'&&typeof group.name==='string'&&
 ['ledger','members','reviews','charges'].every(field=>Array.isArray(group[field]))&&
 typeof group.start==='string'&&/^\d{4}-(0[1-9]|1[0-2])$/.test(group.start));
}
const html = readFileSync(path.join(__dirname,'Kikoba_Pilot.html'));
function equal(a,b){
 const x=Buffer.from(a),y=Buffer.from(b);
 return x.length===y.length && timingSafeEqual(x,y);
}
const server=http.createServer(async (req,res)=>{
 const reply=(status,body)=>{
  res.writeHead(status,{'content-type':'application/json','cache-control':'no-store'});
  res.end(JSON.stringify(body));
 };
 const url=new URL(req.url,'http://localhost');
 if(req.method==='GET'&&url.pathname==='/'){
  res.writeHead(200,{'content-type':'text/html; charset=utf-8','cache-control':'no-store'});return res.end(html);
 }
 if(req.method==='GET'&&url.pathname==='/api/inbox'){
  if(!equal(req.headers.authorization||'', 'Bearer '+admin))return reply(401,{error:'Unauthorized'});
  const after=Number(url.searchParams.get('after')||0);
  if(!Number.isSafeInteger(after)||after<0)return reply(400,{error:'Invalid cursor'});
  return reply(200,inbox.all(after));
 }
 if(req.method==='GET'&&url.pathname==='/api/connection-status'){
  return reply(200,{connected:Boolean(readLedger.get())});
 }
 if(url.pathname==='/api/ledger'&&(req.method==='GET'||req.method==='PUT')){
  if(!equal(req.headers.authorization||'', 'Bearer '+admin))return reply(401,{error:'Unauthorized'});
  if(req.method==='GET')return reply(200,clientLedger(readLedger.get()));
  try{
   const chunks=[];let size=0;
   for await(const chunk of req){size+=chunk.length;if(size>8*1024*1024)return reply(413,{error:'Ledger exceeds upload limit'});chunks.push(chunk);}
   const {revision,state}=JSON.parse(Buffer.concat(chunks).toString('utf8'));
   if(!Number.isSafeInteger(revision)||revision<0||!validateState(state))return reply(400,{error:'Invalid ledger'});
   const result=commit(()=>{
    const current=readLedger.get();
    if(revision!==(current?.revision||0))return {conflict:true,...clientLedger(current)};
    const initialCursor=Number.isSafeInteger(state.smsCursor)&&state.smsCursor>0?state.smsCursor:0;
    const lastSms=db.prepare('SELECT IFNULL(MAX(seq),0) AS seq FROM sms').get().seq;
    const cursor=applyPending(state,current?.cursor??Math.min(initialCursor,lastSms));
    delete state.smsCursor;
    writeLedger.run(revision+1,JSON.stringify(state),cursor);
    return {revision:revision+1,state};
   });
   return reply(result.conflict?409:200,result);
  }catch(error){return reply(error instanceof SyntaxError?400:500,{error:'Unable to save ledger'});}
 }
 const infini=url.pathname==='/api/infinireach';
 if(req.method!=='POST'||(!infini&&url.pathname!=='/api/sms'))return reply(404,{error:'Not found'});
 try{
  const chunks=[];let size=0;
  for await(const chunk of req){size+=chunk.length;if(size>32768)return reply(413,{error:'Payload too large'});chunks.push(chunk);}
  const body=Buffer.concat(chunks);
  let data, p, device;
  if(infini){
   const secret=process.env.KIKOBA_INFINIREACH_SECRET;
   if(!secret)return reply(503,{error:'InfiniReach secret is not configured'});
   const signature=createHmac('sha256',secret).update(body).digest('hex');
   if(!equal(req.headers['x-webhook-signature']||'',signature))return reply(401,{error:'Invalid signature'});
   data=JSON.parse(body.toString('utf8'));
   if(data.event!=='message.inbound')return reply(400,{error:'Expected message.inbound'});
   p={message:data.data?.body,messageId:data.data?.messageId,sender:data.data?.from};
   device='infinireach';
  }else{
   const stamp=req.headers['x-timestamp']||'',sig=req.headers['x-signature']||'';
   const expected=createHmac('sha256',key).update(body).update(stamp).digest('hex');
   if(!/^\d{10}$/.test(stamp)||Math.abs(Date.now()/1000-Number(stamp))>900||!equal(sig,expected))return reply(401,{error:'Invalid signature'});
   data=JSON.parse(body.toString('utf8'));
   if(data.event!=='sms:received')return reply(400,{error:'Expected sms:received'});
   p=data.payload;
   device=data.deviceId;
  }
  if(!p||typeof p.message!=='string'||p.message.length>3000||!p.message.trim()||typeof device!=='string'||!device||device.length>128||typeof p.messageId!=='string'||!p.messageId||p.messageId.length>128)return reply(400,{error:'Invalid SMS event'});
  const sender=process.env.KIKOBA_SMS_SENDER;
  if(sender&&p.sender!==sender)return reply(200,{status:'ignored sender'});
  const result=commit(()=>{
   const inserted=insert.run(device,p.messageId,p.message,new Date().toISOString());
   const current=readLedger.get();
   if(inserted.changes&&current){
    const state=JSON.parse(current.state);
    const cursor=applyPending(state,current.cursor);
    writeLedger.run(current.revision+1,JSON.stringify(state),cursor);
   }
   return inserted;
  });
  return reply(200,{status:result.changes?'stored':'duplicate'});
 }catch(e){return reply(e instanceof SyntaxError?400:500,{error:e instanceof SyntaxError?'Invalid JSON':'Unable to record SMS'});}
});
server.listen(Number(process.env.PORT || process.env.KIKOBA_PORT || 8787),process.env.PORT ? '0.0.0.0' : '127.0.0.1',()=>console.log('Kikoba pilot ready at '+JSON.stringify(server.address())));
