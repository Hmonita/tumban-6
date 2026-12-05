// Offline logic test with fake sockets (no network, no ws package needed)
const fs=require('fs'),vm=require('vm'),path=require('path'),EE=require('events');
global.window=global;
require('./public/js/schemapack.js');
for(const f of ['vars.js','shared.js']) vm.runInThisContext(fs.readFileSync('public/js/'+f,'utf8'));
const Game=require('./game');
const assert=require('assert');
const g=new Game();
function mk(){const ws=new EE();ws.readyState=1;ws.bufferedAmount=0;ws.out=[];ws.send=(b)=>ws.out.push(Buffer.from(b));ws.terminate=()=>{};return ws;}
const dec={[MSG.welcome]:welcomeSchema,[MSG.getonearray]:getOneArraySchema,[MSG.sync]:syncSchema,[MSG.itemDie]:coinDieSchema,[MSG.receiveDamage]:inflingeDamageSchema,[MSG.event]:eventSchema,[MSG.selfUpdate]:updateSelfSchema,[MSG.send_chat]:chatMessageClientSchema};
const take=(ws,id)=>ws.out.filter(b=>b[0]===id).map(b=>dec[id].decode(b));
const send=(ws,id,schema,d)=>{const b=Buffer.from(schema.encode(d));b[0]=id;ws.emit('message',b,true);};
const a=mk(),b=mk();g.connect(a);g.connect(b);
const A=take(a,MSG.welcome)[0].userid,B=take(b,MSG.welcome)[0].userid;
send(a,MSG.join,joinSchema,{__empty:0,name:'<b>Ann</b>',skin:'cara6'});
send(b,MSG.join,joinSchema,{__empty:0,name:'Bob',skin:'cara7'});
// floors packet
const fl=a.out.find(x=>x[0]===MSG.getfloors); const fd=floorSchema.decode(fl)[0];
assert(fd.length===g.floors.length); console.log('floors',fd.length);
const ga=take(a,MSG.getonearray); console.log('A got objects',ga.map(x=>x.list.map(o=>o.name+':'+o.id)));
assert(ga[0].list.some(o=>o.id===A));
// movement + physics
for(let i=0;i<60;i++) g.tick();
const pa=g.players.get(A); console.log('A settled y=',pa.y.toFixed(2),'onGround',pa.onGround); assert(pa.onGround&&Math.abs(pa.y-55)<0.1);
send(a,MSG.movement,movementSchema,{__empty:0,id:IActions.right,state:1});
const x0=pa.x; for(let i=0;i<30;i++) g.tick(); assert(pa.x>x0+30,'moved right'); 
send(a,MSG.movement,movementSchema,{__empty:0,id:IActions.right,state:0});
pa.x=1650;pa.vx=0;for(let i=0;i<5;i++)g.tick();
send(a,MSG.movement,movementSchema,{__empty:0,id:IActions.jump,state:1});
let maxy=0; for(let i=0;i<30;i++){g.tick();maxy=Math.max(maxy,pa.y);} console.log('jump apex',maxy.toFixed(1)); assert(maxy>70);
const syncs=take(b,MSG.sync); assert(syncs.length>0); console.log('sync sample',JSON.stringify(syncs[syncs.length-1]));
// chat escaping
send(a,MSG.send_chat,chatMessageSchema,{__empty:0,text:'<img src=x onerror=alert(1)>'});
console.log('chat',take(b,MSG.send_chat).pop());
// combat: put B next to A
const pb=g.players.get(B); pb.x=pa.x+8; pb.y=pa.y; pa.r=0;
for(let i=0;i<10;i++){send(a,MSG.movement,movementSchema,{__empty:0,id:IActions.attack,state:1}); pa.lastAttack=0; pb.x=pa.x+8;pb.y=pa.y;}
console.log('B life',pb.life,'dmg msgs',take(a,MSG.receiveDamage).length);
assert(pb.life<=0 && !pb.joined);
assert(take(a,MSG.itemDie).some(x=>x.id===B)); console.log('B died, A coins',pa.coins);
// rejoin after death
send(b,MSG.join,joinSchema,{__empty:0,name:'Bob',skin:'cara7'}); assert(pb.joined&&pb.life===100);
// day/night + selfUpdate
g.phaseEnds=0; g.tick(); assert(g.night); for(let i=0;i<60;i++)g.tick();
console.log('selfUpdate',JSON.stringify(take(a,MSG.selfUpdate).pop()));
// water
const pw=g.players.get(A); pw.x=900;pw.y=30;pw.vx=pw.vy=0;for(let i=0;i<30;i++)g.tick(); console.log('in water',pw.inWater,pw.y.toFixed(1));
// disconnect
a.emit('close'); assert(take(b,MSG.itemDie).some(x=>x.id===A)); console.log('ALL OK');
