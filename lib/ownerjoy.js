// lib/ownerjoy.js — „Табло на собственика“ в стил Joy: един екран, едно изречение, три числа, графика, клиенти, склад.
// Само четене; същите части като пълното табло (?view=ownerdata&part=point|cex|stock). Пълното табло: ?view=owner&full=1.
const HEAD = String.raw`<!DOCTYPE html>
<html lang="bg">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>MOTAMO · Табло</title><meta name="theme-color" content="#ECEEF2">
<link rel="preconnect" href="https://fonts.googleapis.com">
<link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
<link href="https://fonts.googleapis.com/css2?family=Inter:opsz,wght@14..32,400..600&family=Source+Serif+4:ital,opsz,wght@0,8..60,400;1,8..60,400&display=swap&subset=cyrillic" rel="stylesheet">
<style>
:root{
  --backdrop:#ECEEF2;--sidebar:#F7F8FA;--canvas:#fff;--subtle:#F5F6F8;--hairline:rgba(16,24,40,.07);
  --ink:#15181F;--ink-2:#4A505C;--ink-3:#8A909C;
  --accent-900:#0F3D2E;--accent-600:#1F7A5A;--accent-100:#E6F2EC;--accent-50:#F3F8F5;--warn:#B5553A;
  --font-sans:"Inter",ui-sans-serif,system-ui,sans-serif;--font-serif:"Source Serif 4","Iowan Old Style",Georgia,serif;
  --radius-window:28px;--radius-card:20px;--radius-control:12px;
  --shadow-1:0 1px 2px rgba(16,24,40,.03),0 12px 32px -16px rgba(16,24,40,.08);
  --ease-out:cubic-bezier(.22,1,.36,1);
}
*{box-sizing:border-box}
html{-webkit-text-size-adjust:100%}
body{margin:0;background:var(--backdrop);color:var(--ink);font:400 15px/1.55 var(--font-sans);font-optical-sizing:auto;-webkit-font-smoothing:antialiased;padding:48px}
.win{max-width:1180px;margin:0 auto;background:var(--canvas);border-radius:var(--radius-window);box-shadow:0 48px 96px -32px rgba(16,24,40,.16);padding:40px 56px 64px}
.num,.tab{font-variant-numeric:tabular-nums}
/* top bar */
.bar{display:flex;align-items:center;gap:24px;justify-content:space-between;margin-bottom:56px}
.brand{font-weight:500;letter-spacing:.01em}
.nav{display:flex;gap:40px;font-size:15px}
.nav a{color:var(--ink-3);text-decoration:none;padding:6px 0;border-bottom:2px solid transparent;transition:color .15s var(--ease-out)}
.nav a:hover{color:var(--ink-2)}
.nav a.on{color:var(--ink);font-weight:500;border-color:var(--accent-600)}
.upd{display:flex;align-items:center;gap:8px;color:var(--ink-3);font-size:13px}
.upd i{width:6px;height:6px;border-radius:50%;background:var(--accent-600)}
/* header */
.over{font-size:12px;font-weight:500;letter-spacing:.08em;text-transform:uppercase;color:var(--ink-3);margin:0 0 16px}
h1{font:400 44px/1.12 var(--font-serif);letter-spacing:-.015em;margin:0;max-width:20ch;text-wrap:balance;font-optical-sizing:auto}
h1 em{font-style:italic;color:var(--accent-900)}
.lead{color:var(--ink-2);margin:20px 0 0;max-width:52ch;text-wrap:pretty}
/* key numbers */
.keys{display:grid;grid-template-columns:1.7fr 1fr 1fr;margin-top:48px;border-top:1px solid var(--hairline);border-bottom:1px solid var(--hairline)}
.key{padding:32px 32px 32px 0}
.key+.key{padding-left:32px;border-left:1px solid var(--hairline)}
.key .l{font-size:13px;color:var(--ink-3);margin:0 0 12px}
.key .v{font-size:40px;line-height:1.05;letter-spacing:-.03em;font-weight:400;margin:0}
.key.main .v{font-size:68px;line-height:1;letter-spacing:-.04em}
.key .v small{font-size:45%;color:var(--ink-3);letter-spacing:0;margin-left:6px}
.key .d{margin-top:12px;font-size:13px;color:var(--ink-3)}
.up{color:var(--accent-600);font-weight:500}.dn{color:var(--warn);font-weight:500}
/* sections */
section{margin-top:72px}
.sh{display:flex;align-items:flex-end;justify-content:space-between;gap:16px;margin-bottom:24px}
h2{font:400 28px/1.2 var(--font-serif);letter-spacing:-.01em;margin:0}
.seg{display:inline-flex;gap:24px}
.seg button{all:unset;cursor:pointer;font:500 14px var(--font-sans);color:var(--ink-3);padding:6px 0;border-bottom:2px solid transparent;transition:color .15s}
.seg button:hover{color:var(--ink-2)}
.seg button.on{color:var(--ink);border-color:var(--accent-600)}
button:focus-visible,a:focus-visible{outline:2px solid rgba(31,122,90,.35);outline-offset:2px;border-radius:4px}
/* chart */
.chart{position:relative}
.chart svg{display:block;width:100%;height:280px;overflow:visible}
.ln{fill:none;stroke:var(--accent-600);stroke-width:2;stroke-linecap:round;stroke-linejoin:round;stroke-dasharray:1;stroke-dashoffset:1;animation:dr .9s .2s var(--ease-out) forwards}
.ar{opacity:0;animation:fi .8s .5s forwards}
@keyframes dr{to{stroke-dashoffset:0}}@keyframes fi{to{opacity:1}}
.ax{font:400 12px var(--font-sans);fill:var(--ink-3)}
.gl{stroke:var(--hairline);stroke-width:1}
.tipx{position:absolute;pointer-events:none;background:var(--accent-900);color:#fff;border-radius:12px;padding:8px 12px;font-size:13px;display:none;white-space:nowrap}
.tipx b{display:block;font-size:16px;font-weight:500}
.note{color:var(--ink-3);font-size:13px;margin-top:16px}
/* two columns */
.two{display:grid;grid-template-columns:1.15fr 1fr;gap:56px;margin-top:72px}
.two section{margin-top:0}
.row{display:grid;grid-template-columns:minmax(0,1fr) auto auto;gap:24px;align-items:center;min-height:64px;padding:0 16px;margin:0 -16px;border-top:1px solid var(--hairline);border-radius:12px;transition:background .15s}
.row:first-of-type{border-top:0}
.row:hover{background:var(--subtle)}
.row .n{font-weight:500;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.row .n span{display:block;font-weight:400;font-size:13px;color:var(--ink-3)}
.row .m{text-align:right}
.row .dl{min-width:62px;text-align:right;font-size:13px}
.more{display:inline-block;margin-top:16px;font-size:13px;font-weight:500;color:var(--accent-600);text-decoration:none}
.more:hover{text-decoration:underline}
/* deep statement panel: flat, no outer shadow */
.panel{background:var(--accent-900);color:#fff;border-radius:var(--radius-card);padding:40px}
.panel .over{color:rgba(255,255,255,.6)}
.panel .big{font-size:64px;line-height:1;letter-spacing:-.04em;margin:0}
.panel .big small{font-size:45%;color:rgba(255,255,255,.6);letter-spacing:0;margin-left:8px}
.panel p.t{color:rgba(255,255,255,.72);margin:16px 0 32px;max-width:36ch}
.sup{display:grid;grid-template-columns:minmax(0,1fr) auto;gap:16px;padding:16px 0;border-top:1px solid rgba(255,255,255,.12)}
.sup b{font-weight:500}.sup span{display:block;font-size:13px;color:rgba(255,255,255,.6)}
.sup .g{display:flex;align-items:center;gap:8px;font-size:13px;color:rgba(255,255,255,.85);white-space:nowrap}
.sup .g i{width:6px;height:6px;border-radius:50%;background:#F0A58C}
.rise{opacity:0;transform:translateY(8px);animation:rise .3s var(--ease-out) forwards}
@keyframes rise{to{opacity:1;transform:none}}
@media(max-width:900px){body{padding:16px}.win{padding:24px 24px 48px;border-radius:24px}.nav{display:none}.bar{margin-bottom:40px}h1{font-size:34px}
 .keys{grid-template-columns:1fr}.key,.key+.key{padding:24px 0;border-left:0}.key+.key{border-top:1px solid var(--hairline)}.key.main .v{font-size:56px}
 .two{grid-template-columns:1fr;gap:72px}.panel{padding:28px}.panel .big{font-size:52px}}
@media(prefers-reduced-motion:reduce){*{animation:none!important;transition:none!important}.rise,.ar{opacity:1;transform:none}.ln{stroke-dashoffset:0}}
</style>
</head>
<body>
<div class="win" id="win" style="visibility:hidden">
  <div class="bar">
    <div class="brand">MOTAMO</div>
    <nav class="nav"><a class="on" href="#">Преглед</a><a id="full" href="#">Подробно табло</a></nav>
    <div class="upd"><i></i><span id="upd"></span><button id="rf" style="all:unset;cursor:pointer;margin-left:12px;color:var(--accent-600);font-weight:500">↻ Обнови</button></div>
  </div>

  <header class="rise">
    <p class="over" id="over"></p>
    <h1 id="h1"></h1>
    <p class="lead" id="lead"></p>
  </header>

  <div class="keys rise" style="animation-delay:.06s">
    <div class="key main"><p class="l" id="k1l"></p><p class="v num"><span id="k1v">0</span><small>€</small></p><p class="d" id="k1d"></p></div>
    <div class="key"><p class="l">Цех · днес</p><p class="v num"><span id="k2v">0</span><small>€</small></p><p class="d" id="k2d"></p></div>
    <div class="key"><p class="l">Точка · днес</p><p class="v num"><span id="k3v">0</span><small>€</small></p><p class="d" id="k3d"></p></div>
  </div>

  <section class="rise" style="animation-delay:.12s">
    <div class="sh"><h2>Оборот, последните 30 дни</h2>
      <div class="seg" id="seg"><button class="on" data-v="both">Двете</button><button data-v="cex">Цех</button><button data-v="point">Точка</button></div></div>
    <div class="chart" id="chart"><svg id="svg" role="img" aria-label="Оборот по дни"></svg><div class="tipx" id="tip"></div></div>
    <p class="note">Нето, без ДДС. Неделя и събота с малко или без продажби са нормални — цехът кара по график.</p>
  </section>

  <div class="two">
    <section class="rise" style="animation-delay:.18s">
      <div class="sh"><h2>Клиенти на цеха</h2><span class="note" style="margin:0">последните 30 дни</span></div>
      <div id="cl"></div>
      <a class="more" id="full2" href="#">Всички клиенти и още →</a>
    </section>
    <section class="rise" style="animation-delay:.24s">
      <div class="panel">
        <p class="over">Склад</p>
        <p class="big num"><span id="rk">0</span><small>артикула</small></p>
        <p class="t">ще свършат преди следващата доставка. Поръчай навреме.</p>
        <div id="sp"></div>
      </div>
    </section>
  </div>
</div>

`;
const SCRIPT = String.raw`
function boot(D){
var $=function(i){return document.getElementById(i)};
var nf=new Intl.NumberFormat("bg-BG",{maximumFractionDigits:0});
var reduce=matchMedia("(prefers-reduced-motion: reduce)").matches;
function eur(n){return nf.format(Math.round(n||0))}
function esc(s){return String(s==null?"":s).replace(/[&<>"]/g,function(c){return{"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;"}[c]})}
function pct(c,p){return p>0?Math.round((c-p)/p*100):null}
function dl(p,txt){if(p==null)return txt;return '<span class="'+(p>=0?'up':'dn')+'">'+(p>=0?'▲ ':'▼ ')+Math.abs(p)+' %</span> '+txt}
function countUp(el,to){if(reduce){el.textContent=eur(to);return}var t0=null;(function f(ts){if(!t0)t0=ts;var p=Math.min(1,(ts-t0)/700),e=1-Math.pow(1-p,3);el.textContent=eur(to*e);if(p<1)requestAnimationFrame(f)})(performance.now?performance.now():0);requestAnimationFrame(function g(ts){})}
function animate(el,to){if(reduce){el.textContent=eur(to);return}var s=performance.now();(function f(){var p=Math.min(1,(performance.now()-s)/700),e=1-Math.pow(1-p,3);el.textContent=eur(to*e);if(p<1)requestAnimationFrame(f)})()}

// заглавие и числа
var d=new Date(D.to+"T12:00:00Z");
$("over").textContent=new Intl.DateTimeFormat("bg-BG",{weekday:"long",day:"numeric",month:"long",year:"numeric",timeZone:"UTC"}).format(d);
$("upd").textContent="обновено "+D.stamp;
var pc=pct(D.mtdC.cur,D.mtdC.prev),pp=pct(D.mtdP.cur,D.mtdP.prev),both=D.mtdC.cur+D.mtdP.cur,bothPrev=D.mtdC.prev+D.mtdP.prev,pb=pct(both,bothPrev);
function sent(){
  var c=pc==null?"Цехът няма база за сравнение":"Цехът е <em>"+(pc>=0?"над":"под")+"</em> миналия месец с "+Math.abs(pc)+" %";
  var p=pp==null?"":", точката е "+(pp>=0?"над":"под")+" с "+Math.abs(pp)+" %";
  return c+p+".";
}
$("h1").innerHTML=sent();
$("lead").textContent=D.riskN==null?"Склад: не се чете сега — натисни Обнови.":D.riskN>0?D.riskN+" артикула в склада ще свършат преди доставка — виж най-долу.":"Складът е спокоен: нищо не свършва преди доставка.";
$("k1l").textContent="Този месец до днес · цех и точка";
animate($("k1v"),both);
$("k1d").innerHTML=dl(pb,"спрямо същите "+D.mtdC.days+" дни на "+D.prevName);
animate($("k2v"),D.cToday);$("k2d").textContent=D.cN+" стокови";
animate($("k3v"),D.pToday);$("k3d").textContent=D.pN+" сметки"+(D.hm?" до "+D.hm:"");

// графика
var mode="both";
function pts(){return D.pS.map(function(p,i){var c=D.cS[i].v,v=mode==="cex"?c:mode==="point"?p.v:c+p.v;return{d:p.d,v:v,c:c,p:p.v}})}
function draw(){
  var S=pts(),svg=$("svg"),W=1000,H=280,L=44,B=28,T=12,R=8,max=Math.max.apply(null,S.map(function(x){return x.v}))||1;
  var p10=Math.pow(10,Math.floor(Math.log10(max))),f=max/p10,nm=(f<=1?1:f<=2?2:f<=2.5?2.5:f<=5?5:10)*p10;
  var iw=W-L-R,ih=H-T-B,X=function(i){return L+i/(S.length-1)*iw},Y=function(v){return T+ih-v/nm*ih};
  var g="",a=[0,.5,1];
  a.forEach(function(t){var y=Y(nm*t);g+='<line class="gl" x1="'+L+'" x2="'+(W-R)+'" y1="'+y+'" y2="'+y+'"/><text class="ax" x="0" y="'+(y+4)+'">'+(nm*t>=1000?nf.format(nm*t/1000)+" хил.":eur(nm*t))+'</text>'});
  // гладка линия (монотонна)
  var dd="";S.forEach(function(s,i){var x=X(i),y=Y(s.v);if(!i)dd+="M"+x+" "+y;else{var px=X(i-1),py=Y(S[i-1].v),cx=(px+x)/2;dd+=" C"+cx+" "+py+" "+cx+" "+y+" "+x+" "+y}});
  var area=dd+" L"+X(S.length-1)+" "+(T+ih)+" L"+X(0)+" "+(T+ih)+"Z";
  var lab="";[0,Math.round((S.length-1)/2),S.length-1].forEach(function(i){var t=S[i].d;lab+='<text class="ax" text-anchor="'+(i===0?"start":i===S.length-1?"end":"middle")+'" x="'+X(i)+'" y="'+(H-6)+'">'+t.slice(8)+"."+t.slice(5,7)+"</text>"});
  svg.setAttribute("viewBox","0 0 "+W+" "+H);
  svg.innerHTML='<defs><linearGradient id="ga" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#1F7A5A" stop-opacity=".16"/><stop offset="1" stop-color="#1F7A5A" stop-opacity="0"/></linearGradient></defs>'+g+'<path class="ar" d="'+area+'" fill="url(#ga)"/><path class="ln" pathLength="1" d="'+dd+'"/>'+lab+'<line id="gd" class="gl" y1="'+T+'" y2="'+(T+ih)+'" style="display:none"/><circle id="dot" r="5" fill="#1F7A5A" stroke="#fff" stroke-width="3" style="display:none"/>';
  var tip=$("tip"),gd=$("gd"),dot=$("dot");
  svg.onmousemove=function(e){var r=svg.getBoundingClientRect(),rx=(e.clientX-r.left)/r.width*W,i=Math.max(0,Math.min(S.length-1,Math.round((rx-L)/iw*(S.length-1)))),s=S[i],x=X(i),y=Y(s.v);
    gd.setAttribute("x1",x);gd.setAttribute("x2",x);gd.style.display="";dot.setAttribute("cx",x);dot.setAttribute("cy",y);dot.style.display="";
    var wd=new Intl.DateTimeFormat("bg-BG",{weekday:"short",day:"numeric",month:"short",timeZone:"UTC"}).format(new Date(s.d+"T12:00:00Z"));
    tip.innerHTML="<b class='num'>"+eur(s.v)+" €</b>"+wd+(mode==="both"?"<br>цех "+eur(s.c)+" · точка "+eur(s.p):"");
    tip.style.display="block";var px=x/W*r.width;tip.style.left=Math.min(Math.max(8,px-tip.offsetWidth/2),r.width-tip.offsetWidth-8)+"px";tip.style.top=Math.max(0,y/H*r.height-tip.offsetHeight-14)+"px"};
  svg.onmouseleave=function(){tip.style.display="none";gd.style.display="none";dot.style.display="none"};
}
draw();
$("seg").onclick=function(e){var b=e.target.closest("button");if(!b)return;mode=b.dataset.v;[].forEach.call($("seg").children,function(x){x.classList.toggle("on",x===b)});draw()};

// клиенти
$("cl").innerHTML=D.clients.map(function(c){return '<div class="row"><div class="n">'+esc(c.name)+'<span>'+c.n+' стокови</span></div><div class="m num">'+eur(c.v)+' €</div><div class="dl num">'+(c.delta==null?"":'<span class="'+(c.delta>=0?'up':'dn')+'">'+(c.delta>=0?'▲ ':'▼ ')+Math.abs(c.delta)+' %</span>')+'</div></div>'}).join("");

// склад
animate($("rk"),D.riskN||0);
$("sp").innerHTML=D.groups.map(function(g){var it=g.items.slice(0,2).map(function(x){return esc(x.n)}).join(", ");return '<div class="sup"><div><b>'+esc(g.sup)+'</b><span>'+esc(it)+(g.n>2?" и още "+(g.n-2):"")+'</span></div><div class="g"><i></i>'+g.n+' арт. · '+Math.abs(Math.round(g.worst))+' дни късно</div></div>'}).join("");
}
var C=window.C;
function gp(p){return fetch("/api/cex-plan?view=ownerdata&part="+p+"&k="+encodeURIComponent(C.k),{cache:"no-store"}).then(function(r){return r.json()})}
function tm(){return new Intl.DateTimeFormat("bg-BG",{timeZone:"Europe/Sofia",hour:"2-digit",minute:"2-digit",hour12:false}).format(new Date())}
function mname(ym){return new Intl.DateTimeFormat("bg-BG",{month:"long",timeZone:"UTC"}).format(new Date(ym+"-15T12:00:00Z"))}
function go(){
  document.getElementById("upd").textContent="зареждам…";
  Promise.all([gp("point"),gp("cex"),gp("stock").catch(function(){return{ok:false}})]).then(function(r){
    var p=r[0],c=r[1],s=r[2];if(!p.ok||!c.ok)throw new Error("x");
    boot({to:p.to,stamp:tm(),pS:p.series.slice(-30),cS:c.series.slice(-30),cToday:c.today,cN:c.stokovi_n,pToday:p.today,pN:p.cmp?p.cmp.todayN:0,hm:p.cmp?p.cmp.hm:null,
      mtdC:c.mtd,mtdP:p.mtd,prevName:mname(p.mtd.prevMonth),riskN:s.ok?s.risk_n:null,groups:s.ok?s.groups:[],clients:c.clients.slice(0,8)});
    document.getElementById("win").style.visibility="visible";
  }).catch(function(){document.getElementById("upd").innerHTML="не се чете сега";document.getElementById("win").style.visibility="visible"});
}
document.getElementById("full").href=document.getElementById("full2").href=C.full||"#";
document.getElementById("rf").onclick=function(){location.reload()};
go();setInterval(function(){location.reload()},300000);
`;
const TAIL = String.raw`
</body>
</html>
`;
function page(k, links) {
  const cfg = JSON.stringify({ k, full: (links && links.full) || "" }).replace(/</g, "\u003c");
  return HEAD + "<script>window.C=" + cfg + "</script><script>" + SCRIPT + "</script>" + TAIL;
}
module.exports = { page };
