const http = require('node:http');
const {DatabaseSync} = require('node:sqlite');
const {createHmac, timingSafeEqual} = require('node:crypto');
const {readFileSync} = require('node:fs');
const path = require('node:path');
const key = process.env.KIKOBA_SMS_KEY;
const admin = process.env.KIKOBA_ADMIN_KEY;
if (!key || !admin || key === admin || admin.length < 24) throw Error('Set KIKOBA_SMS_KEY and a separate KIKOBA_ADMIN_KEY of at least 24 characters.');
const db = new DatabaseSync(path.join(__dirname, 'inbox.sqlite'));
db.exec('CREATE TABLE IF NOT EXISTS sms (seq INTEGER PRIMARY KEY, device TEXT NOT NULL, message_id TEXT NOT NULL, message TEXT NOT NULL, UNIQUE(device,message_id))');
const insert = db.prepare('INSERT OR IGNORE INTO sms(device,message_id,message) VALUES(?,?,?)');
const inbox = db.prepare('SELECT seq,message FROM sms WHERE seq>? ORDER BY seq LIMIT 100');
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
  const result=insert.run(device,p.messageId,p.message);
  return reply(200,{status:result.changes?'stored':'duplicate'});
 }catch(e){return reply(e instanceof SyntaxError?400:500,{error:e instanceof SyntaxError?'Invalid JSON':'Unable to record SMS'});}
});
server.listen(Number(process.env.PORT || process.env.KIKOBA_PORT || 8787),process.env.PORT ? '0.0.0.0' : '127.0.0.1',()=>console.log('Kikoba pilot ready at '+JSON.stringify(server.address())));
