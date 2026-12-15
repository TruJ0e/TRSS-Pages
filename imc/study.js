(() => {
"use strict";
const Q=window.IMC_QUESTIONS,C=window.IMC_CARDS,CR=window.IMC_CRAM,root=document.getElementById("content");
const el=(tag,txt,cls)=>{const n=document.createElement(tag);if(txt!==undefined)n.textContent=txt;if(cls)n.className=cls;return n};
const btn=(text,fn,cls)=>{const b=el("button",text,cls);b.type="button";b.onclick=fn;return b};
const panel=()=>{const n=el("div",undefined,"panel");root.append(n);return n};
const shuffle=a=>{const b=a.slice();for(let i=b.length-1;i>0;i--){const j=Math.floor(Math.random()*(i+1));[b[i],b[j]]=[b[j],b[i]]}return b};
let mode="review",deck=[],idx=0,score=0,missed=[],revealed=false;
function begin(m,items){mode=m;deck=items||shuffle(m==="flash"?C:m==="quiz"?C:Q);idx=0;score=0;missed=[];revealed=false;render()}
function render(){root.replaceChildren();document.querySelectorAll("[data-mode]").forEach(b=>b.setAttribute("aria-pressed",String(b.dataset.mode===mode)));
if(mode==="review"){const p=panel();p.append(el("h2","Memorize these first"));const dl=el("dl");CR.forEach(([t,a])=>dl.append(el("dt",t),el("dd",a)));p.append(dl);const all=panel();all.append(el("h2","All 44 exam questions"));Q.forEach(q=>{const d=el("details");d.append(el("summary",q.id+". "+q.question),el("p",q.answer));all.append(d)});return}
if(mode==="games"){const p=panel();p.append(el("h2","Choose a game"),el("p","IMC is selected automatically. Start in Relaxed mode for easy practice."));const g=el("div",undefined,"gamegrid");[["runner","Term Runner"],["hop","Term Hop"],["tetris","Term Skydive"],["match","Memory Match"],["blitz","True or False"],["scramble","Word Wheel"],["rush","Type Rush"]].forEach(([id,t])=>{const a=el("a",t,"link");a.href="../games/"+id+"/?chapter=imc";g.append(a)});p.append(g);return}
const p=panel();
if(idx>=deck.length){p.append(el("h2","Finished"),el("p",score+" / "+deck.length+" correct"));if(missed.length)p.append(btn("Retry missed ("+missed.length+")",()=>begin(mode,shuffle(missed)),"primary"));p.append(btn("Start again",()=>begin(mode)));return}
const item=deck[idx];p.append(el("p",(idx+1)+" of "+deck.length+" · "+score+" correct","muted"));
const next=ok=>{if(ok)score++;else missed.push(item);idx++;revealed=false;render()};
if(mode==="quiz"){p.append(el("h2","Which term matches this meaning?"),el("p",item.simple));const options=el("div",undefined,"options");let answered=false;const pool=shuffle(C.filter(c=>c.id!==item.id&&c.term!==item.term&&c.simple!==item.simple)).slice(0,3);const choices=shuffle([item,...pool]);const feedback=el("p");const advance=btn("Next",()=>next(feedback.dataset.ok==="true"),"primary");advance.hidden=true;choices.forEach(c=>{const b=btn(c.term,()=>{if(answered)return;answered=true;const ok=c.id===item.id;feedback.dataset.ok=String(ok);options.querySelectorAll("button").forEach((n,i)=>{n.disabled=true;if(choices[i].id===item.id)n.classList.add("correct")});if(!ok)b.classList.add("wrong");feedback.textContent=ok?"Correct.":"Correct answer: "+item.term;advance.hidden=false});options.append(b)});p.append(options,feedback,advance);return}
p.append(el("h2",mode==="flash"?item.term:item.question));if(mode==="short"){const t=el("textarea");t.placeholder="Say or type your answer before checking.";t.setAttribute("aria-label","Your answer");p.append(t)}
const answer=el("p",mode==="flash"?item.simple:item.answer,"answer");answer.hidden=true;const actions=el("div",undefined,"row");actions.hidden=true;actions.append(btn("I missed it",()=>next(false)),btn("I knew it",()=>next(true),"primary"));const show=btn("Show answer",()=>{revealed=true;answer.hidden=false;actions.hidden=false;show.hidden=true},"primary");p.append(show,answer,actions)}
document.querySelectorAll("[data-mode]").forEach(b=>b.onclick=()=>{const m=b.dataset.mode;if(m==="review"||m==="games"){mode=m;render()}else begin(m)});render();
})();