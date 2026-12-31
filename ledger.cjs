'use strict';
const {randomUUID:uid}=require('node:crypto');
function importSms(state,raw,receivedAt=new Date().toISOString()){
 const g=()=>state.groups.find(group=>group.id===state.selected)||state.groups[0];
const tz='Africa/Dar_es_Salaam';
const today=()=>new Intl.DateTimeFormat('en-CA',{timeZone:tz,year:'numeric',month:'2-digit',day:'2-digit'}).format(new Date());
const currentMonth=()=>today().slice(0,7);
const phone=x=>String(x).replace(/\D/g,'').replace(/^0(?=\d{9}$)/,'255');
const tzs=x=>'TSh '+new Intl.NumberFormat('en-TZ',{maximumFractionDigits:2}).format(x);
const total=arr=>arr.reduce((a,b)=>a+b,0);

function addMonths(month,n){const [y,m]=month.split('-').map(Number);const d=new Date(Date.UTC(y,m-1+n,1));return d.toISOString().slice(0,7);}
function accrue(group){for(let m=group.start;m<=currentMonth();m=addMonths(m,1)){for(const member of group.members.filter(p=>p.joined<=m)){if(!group.charges.some(c=>c.member===member.id&&c.month===m))group.charges.push({member:member.id,month:m,amount:socialFee(group,m)});}}}
function schedule(loan){let principal=loan.amount;const rows=[];for(let i=0;i<loan.months;i++){const part=i===loan.months-1?principal:Math.floor(loan.amount/loan.months);const basis=loan.method==='reducing'?principal:loan.amount;const interest=loan.method==='once'&&i!==0?0:Math.round(basis*loan.rate/100);const month=addMonths(loan.date.slice(0,7),i+1);const [y,m]=month.split('-').map(Number);const last=new Date(Date.UTC(y,m,0)).getUTCDate();rows.push({due:month+'-'+String(Math.min(last,Number(loan.date.slice(8,10)))).padStart(2,'0'),part,interest});principal-=part;}return rows;}
function balance(loan, group=g()){const rows=schedule(loan);const interest=total(rows.map(x=>x.interest));const payments=group.ledger.filter(x=>x.type==='repay'&&x.loan===loan.id).sort((a,b)=>a.date.localeCompare(b.date));let remaining=total(payments.map(x=>x.amount));let interestPaid=0,principalPaid=0;for(const row of rows){const i=Math.min(remaining,row.interest);remaining-=i;interestPaid+=i;const p=Math.min(remaining,row.part);remaining-=p;principalPaid+=p;}return {interest,interestPaid,principalPaid,paid:interestPaid+principalPaid,debt:loan.amount+interest-interestPaid-principalPaid,principalDue:loan.amount-principalPaid,interestDue:interest-interestPaid,rows};}

function parseSMS(raw){
const t=raw.replace(/\s+/g,' ').trim();
const share=t.match(/^(\d+)\s*\(([^)]+)\)\s+amenunua hisa za thamani ya Tsh\.?\s*([\d,.]+) toka kikundi cha (.+?) tarehe (\d{2})\/(\d{2})\/(\d{4}) at (\d{2}:\d{2})\.?$/i);
const repay=t.match(/^(\d+)\s*\(([^)]+)\)\s+amelipa Tsh\.?\s*([\d,.]+) kama marejesho ya mkopo wa kikundi cha (.+?)\s*(\d{2})\/(\d{2})\/(\d{4}) saa (\d{2}:\d{2})\.?$/i);
const loan=t.match(/^([A-Z0-9]+)\s+imethibitishwa\.\s*Mkopo wa (.+?) wa Tsh\.?\s*([\d,.]+) toka kikundi cha (.+?) umepelekwa kwa (\d+)\s*\(([^)]+)\)\.\s*Tarehe (\d{4}-\d{2}-\d{2}) saa (\d{2}:\d{2}:\d{2})\.\s*Salio la kikundi ni Tsh\.?\s*([\d,.]+)\.?$/i);
const value=s=>Number(s.replaceAll(',',''));
if(loan)return {type:'loan',reference:loan[1].toUpperCase(),loanType:loan[2],amount:value(loan[3]),group:loan[4],phone:phone(loan[5]),person:loan[6],date:loan[7],time:loan[8],groupBalance:value(loan[9].replace(/\.$/,''))};
const match=share||repay;if(!match)return null;
return {type:share?'share':'repay',phone:phone(match[1]),person:match[2],amount:value(match[3]),group:match[4],date:match[7]+'-'+match[6]+'-'+match[5],time:match[8]};
}
const key=s=>s.trim().replace(/\s+/g,' ').toUpperCase();
const fingerprint=d=>[d.type,d.phone,d.amount,d.date,d.time].join('|');
function post(group,type,data){
 const time=data.time||(data.date===today()?new Intl.DateTimeFormat('en-GB',{timeZone:tz,timeStyle:'medium',hourCycle:'h23'}).format(new Date()):undefined);
 group.ledger.push({...data,time,id:uid(),type});
}
function allocateDebtPayment(group,type,data,debt){
 if(!Number.isSafeInteger(data.amount)||data.amount<1||!Number.isSafeInteger(debt)||debt<0){
  throw Error('Hakiki kiasi cha malipo na kiasi cha deni.');
 }
 const paid=Math.min(data.amount,debt);
 const excess=data.amount-paid;
 const paymentId=uid();
 const audit={paymentId,paymentTotal:data.amount};
 if(paid)post(group,type,{...data,...audit,amount:paid});
 if(excess){
  post(group,'share',{
   member:data.member,amount:excess,date:data.date,time:data.time,
   ...audit,allocatedFrom:type,source:'Debt payment surplus',
   ...(paid?{}:{reference:data.reference,fingerprint:data.fingerprint})
  });
 }
 return excess;
}
function smsGroups(name){
 const normalized=key(name);
 const exact=state.groups.filter(group=>key(group.name)===normalized);
 if(exact.length||normalized!=='THINK GROW RICH')return exact;
 return state.groups.filter(group=>group.id==='demo'&&key(group.name)==='THINK GROW RICH · MFANO');
}

function ingestSMS(raw,selectGroup){
  const d=parseSMS(raw);const matches=d?smsGroups(d.group):[];
  const owner=matches.length===1?matches[0]:g();
  let message;
  const entry={id:uid(),data:d,raw:raw,received:today(),receivedAt};
  try{if(!d)throw Error('Muundo wa SMS haujatambulika.');message=recordSMS(owner,d);entry.done=true;entry.status=message.startsWith('Muamala')?'Nakala':'Imerekodiwa';}
  catch(e){entry.reason=e.message;entry.status=e.message.includes('inayofanana')?'Inaweza kuwa nakala':'Inahitaji uhakiki';message='SMS imewekwa kwenye uhakiki. '+e.message;}
  owner.reviews.push(entry);
  if(selectGroup)state.selected=owner.id;
return message;
}
function recordSMS(group,d,target,force=false){
 if(!Number.isSafeInteger(d.amount)||d.amount<1||!Number.isFinite(Date.parse(d.date))||new Date(d.date).toISOString().slice(0,10)!==d.date||d.date>today())throw Error('Kiasi au tarehe ya SMS haiwezi kutumika.');
 if(!smsGroups(d.group).includes(group))throw Error('Jina la kikundi kwenye SMS halilingani na kikundi kilichochaguliwa.');
 if(d.reference&&group.ledger.some(t=>t.reference===d.reference))return 'Muamala huu tayari umerekodiwa.';
 if(!force&&group.ledger.some(t=>t.fingerprint===fingerprint(d)))throw Error('SMS inayofanana tayari ipo. Hakiki kama ni muamala tofauti.');
 const m=group.members.find(m=>m.phone===d.phone);if(!m)throw Error('Sajili mwanachama mwenye namba iliyo kwenye SMS.');
 const data={member:m.id,amount:d.amount,date:d.date,time:d.time,reference:d.reference,fingerprint:fingerprint(d),source:'M-Koba SMS'};
 if(d.type==='repay'){
  const eligible=group.ledger.filter(l=>l.type==='loan'&&l.member===m.id&&l.date<=d.date&&balance(l,group).debt>0);
  const l=target?eligible.find(l=>l.id===target):eligible.length===1?eligible[0]:null;
  if(!l)throw Error('Chagua mkopo unaohusika. Ikiwa haupo, ingiza rekodi ya mkopo kwanza.');
  data.loan=l.id;
  const excess=allocateDebtPayment(group,'repay',data,balance(l,group).debt);
  return excess?'SMS imeingizwa. Ziada imeongezwa kwenye hisa.':'SMS imeingizwa kwenye rekodi.';
 }
 if(d.type==='loan')Object.assign(data,{rate:group.rate,method:group.method,months:group.months,loanType:d.loanType,groupBalance:d.groupBalance});
 post(group,d.type,data);
 return 'SMS imeingizwa kwenye rekodi.';
}

 return ingestSMS(raw,false);
}
module.exports={importSms};
