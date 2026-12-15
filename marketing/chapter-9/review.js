(()=>{"use strict";
const data=window.TRSS_REVIEW,root=document.getElementById("review"),retry=document.getElementById("retry"),missed=new Set();
const e=(tag,text)=>{const n=document.createElement(tag);if(text!==undefined)n.textContent=text;return n};
const button=(label,fn,cls="btn-nav")=>{const b=e("button",label);b.type="button";b.className=cls;b.onclick=fn;return b};
document.getElementById("reviewSource").textContent=data.source||"Answer each question before revealing the answer.";
function quick(){root.replaceChildren(e("h2","Quick Review"));data.quickReview.forEach(item=>{const d=e("div");d.className="review-item";d.append(e("strong",item.term));if(item.cue)d.append(e("p",item.cue));d.append(e("p",item.answer));root.append(d)})}
function short(ids=data.questions.map((_,i)=>i)){
  root.replaceChildren(e("h2","Short Answer ("+ids.length+")"));
  ids.forEach(i=>{const item=data.questions[i],d=e("details"),s=e("summary",(i+1)+". "+item.question),input=e("textarea"),a=e("p",item.answer);
    d.className="review-item";input.placeholder="Type or say your answer.";input.setAttribute("aria-label",item.question);a.hidden=true;
    const mark=ok=>{if(ok)missed.delete(i);else missed.add(i);retry.hidden=!missed.size;d.open=false;s.textContent=(i+1)+". "+item.question+(ok?" — correct":" — review again")};
    const yes=button("I knew it",()=>mark(true)),no=button("I missed it",()=>mark(false));yes.hidden=no.hidden=true;
    const show=button("Show answer",()=>{a.hidden=false;yes.hidden=no.hidden=false;show.hidden=true},"btn-primary");
    d.append(s,input,show,a,yes,no);root.append(d);
  });
}
document.getElementById("quick").onclick=quick;document.getElementById("short").onclick=()=>short();retry.onclick=()=>short([...missed]);quick();
})();