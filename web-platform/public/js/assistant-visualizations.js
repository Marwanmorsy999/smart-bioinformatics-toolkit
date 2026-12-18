// DOM-only renderer for bounded Worker-derived scientific visualization payloads.
// Model text is never interpreted as HTML or SVG.
const SVG="http://www.w3.org/2000/svg";
const COLORS=["#176B67","#6C8E88","#A5B9AE","#C58B55","#7889A6","#A28DB5","#7F9E70","#B8A36C"];
const el=(doc,tag,cls,text)=>{const n=doc.createElement(tag);if(cls)n.className=cls;if(text!==undefined)n.textContent=String(text);return n;};
const svgEl=(doc,tag,attrs)=>{const n=doc.createElementNS(SVG,tag);for(const [k,v] of Object.entries(attrs))n.setAttribute(k,String(v));return n;};
const num=v=>typeof v==="number"&&Number.isFinite(v);
const fmt=v=>new Intl.NumberFormat(undefined,{maximumFractionDigits:3}).format(v);

function bars(doc,chart){
 const rows=(chart.data??[]).filter(x=>typeof x.label==="string"&&num(x.value)&&x.value>=0);
 const max=Math.max(1,...rows.map(x=>x.value)),list=el(doc,"div","ra-viz-bars");
 rows.forEach((item,i)=>{
  const row=el(doc,"div","ra-viz-bar-row"),track=el(doc,"span","ra-viz-bar-track"),fill=el(doc,"span","ra-viz-bar-fill");
  const label=el(doc,"span","ra-viz-bar-label",item.label);
  fill.style.width=Math.min(100,item.value/max*100)+"%";fill.style.background=COLORS[i%COLORS.length];track.append(fill);
  row.append(label,track,el(doc,"span","ra-viz-bar-value",fmt(item.value)+(chart.unit?" "+chart.unit:"")));list.append(row);
 });
 return list;
}
function donut(doc,chart){
 const rows=(chart.data??[]).filter(x=>typeof x.label==="string"&&num(x.value)&&x.value>=0);
 const total=rows.reduce((s,x)=>s+x.value,0);if(!total)return el(doc,"p","ra-viz-empty","No positive values reported.");
 let pos=0;const stops=rows.map((x,i)=>{const a=pos;pos+=x.value/total*100;return COLORS[i%COLORS.length]+" "+a.toFixed(2)+"% "+pos.toFixed(2)+"%";});
 const wrap=el(doc,"div","ra-viz-donut-layout"),disc=el(doc,"div","ra-viz-donut");
 disc.style.background="conic-gradient("+stops.join(",")+")";disc.setAttribute("role","img");disc.setAttribute("aria-label",chart.title+" distribution");
 disc.append(el(doc,"span","ra-viz-donut-hole",fmt(total)));
 const list=el(doc,"ul","ra-viz-legend");
 rows.forEach((x,i)=>{const li=el(doc,"li","ra-viz-legend-item"),sw=el(doc,"span","ra-viz-swatch");
  sw.style.background=COLORS[i%COLORS.length];li.append(sw,el(doc,"span","ra-viz-legend-label",x.label),el(doc,"strong","ra-viz-legend-value",fmt(x.value)));list.append(li);});
 wrap.append(disc,list);return wrap;
}
function scatter(doc,chart){
 const data=(chart.data??[]).filter(p=>typeof p.label==="string"&&num(p.x)&&num(p.y));
 if(!data.length)return el(doc,"p","ra-viz-empty","No coordinates reported.");
 const w=720,h=340,p=48,xs=data.map(d=>d.x),ys=data.map(d=>d.y),minX=Math.min(...xs),maxX=Math.max(...xs),minY=Math.min(...ys),maxY=Math.max(...ys);
 const sx=v=>p+(v-minX)/(maxX-minX||1)*(w-2*p),sy=v=>h-p-(v-minY)/(maxY-minY||1)*(h-2*p);
 const svg=svgEl(doc,"svg",{viewBox:"0 0 "+w+" "+h,role:"img","aria-label":chart.title+" scatter plot"});
 for(let t=0;t<=4;t++){const x=p+t/4*(w-2*p),y=p+t/4*(h-2*p);
  svg.append(svgEl(doc,"line",{x1:x,y1:p,x2:x,y2:h-p,class:"ra-viz-gridline"}),svgEl(doc,"line",{x1:p,y1:y,x2:w-p,y2:y,class:"ra-viz-gridline"}));}
 const xl=svgEl(doc,"text",{x:w/2,y:h-8,"text-anchor":"middle",class:"ra-viz-axis-label"});xl.textContent=chart.x_label||"X";
 const yl=svgEl(doc,"text",{x:14,y:h/2,"text-anchor":"middle",class:"ra-viz-axis-label",transform:"rotate(-90 14 "+h/2+")"});yl.textContent=chart.y_label||"Y";
 svg.append(xl,yl);
 data.forEach((point,i)=>{const cx=sx(point.x),cy=sy(point.y),c=svgEl(doc,"circle",{cx,cy,r:5,fill:COLORS[i%COLORS.length],class:"ra-viz-point",tabindex:0,role:"img","aria-label":point.label+" "+fmt(point.x)+", "+fmt(point.y)});
  const title=svgEl(doc,"title",{});title.textContent=point.label+" · "+fmt(point.x)+", "+fmt(point.y);c.append(title);svg.append(c);
  if(data.length<=14){const t=svgEl(doc,"text",{x:cx+8,y:cy-7,class:"ra-viz-point-label"});t.textContent=point.label;svg.append(t);}
 });
 return svg;
}
function heatmap(doc,chart){
 const labels=chart.labels??[],matrix=chart.matrix??[];if(!labels.length||matrix.length!==labels.length)return el(doc,"p","ra-viz-empty","No distance matrix reported.");
 const table=el(doc,"table","ra-viz-heatmap"),head=el(doc,"thead"),tr=el(doc,"tr");tr.append(el(doc,"th","","Sample"));
 labels.forEach(x=>tr.append(el(doc,"th","",x)));head.append(tr);const body=el(doc,"tbody");
 matrix.forEach((row,i)=>{const r=el(doc,"tr");r.append(el(doc,"th","",labels[i]));row.forEach((v,j)=>{const cell=el(doc,"td","",num(v)?fmt(v):"—");
  if(num(v)){cell.style.backgroundColor="rgba(23,107,103,"+Math.max(.05,Math.min(1,v))+")";cell.title=labels[i]+" vs "+labels[j];}r.append(cell);});body.append(r);});
 table.append(head,body);return table;
}
function table(doc,chart){
 const columns=Array.isArray(chart.columns)?chart.columns.filter(c=>c&&typeof c.key==="string").slice(0,8):[];
 const rows=Array.isArray(chart.rows)?chart.rows.slice(0,12):[];
 if(!columns.length||!rows.length)return el(doc,"p","ra-viz-empty","No tabular rows were reported.");
 const t=el(doc,"table","ra-viz-table"),head=el(doc,"thead"),tr=el(doc,"tr");
 columns.forEach(c=>tr.append(el(doc,"th","",c.label||c.key)));head.append(tr);
 const body=el(doc,"tbody");
 rows.forEach(row=>{const r=el(doc,"tr");
  columns.forEach(c=>{const v=row?.[c.key];const td=el(doc,"td","",v===null||v===undefined?"—":v);
   if(typeof v==="number")td.classList.add("ra-viz-num");r.append(td);});
  body.append(r);});
 t.append(head,body);return t;
}
export function renderAssistantVisualization(payload,doc=globalThis.document){
 if(!payload||typeof payload!=="object"||!doc?.createElement)return null;
 const metrics=Array.isArray(payload.metrics)?payload.metrics.filter(x=>x&&typeof x.label==="string"&&num(x.value)).slice(0,4):[];
 const charts=Array.isArray(payload.charts)?payload.charts.slice(0,4):[];if(!metrics.length&&!charts.length)return null;
 const root=el(doc,"section","ra-visualization");root.setAttribute("aria-label",payload.title||"Scientific result visualization");
 const head=el(doc,"div","ra-viz-heading");head.append(el(doc,"h4","",payload.title||"Scientific result"));
 if(payload.subtitle)head.append(el(doc,"p","",payload.subtitle));root.append(head);
 if(metrics.length){const grid=el(doc,"div","ra-viz-metrics");metrics.forEach(m=>{const card=el(doc,"div","ra-viz-metric");
  card.append(el(doc,"span","ra-viz-metric-label",m.label),el(doc,"strong","ra-viz-metric-value",fmt(m.value)));
  if(m.unit)card.append(el(doc,"span","ra-viz-metric-unit",m.unit));grid.append(card);});root.append(grid);}
 if(charts.length){const grid=el(doc,"div","ra-viz-charts");charts.forEach(c=>{const card=el(doc,"article","ra-viz-chart");card.append(el(doc,"h5","",c.title||"Chart"));
  if(c.type==="bar")card.append(bars(doc,c));else if(c.type==="donut")card.append(donut(doc,c));else if(c.type==="scatter")card.append(scatter(doc,c));else if(c.type==="heatmap")card.append(heatmap(doc,c));else if(c.type==="table")card.append(table(doc,c));else return;
  if(c.note)card.append(el(doc,"p","ra-viz-chart-note",c.note));grid.append(card);});root.append(grid);}
 if(payload.note)root.append(el(doc,"p","ra-viz-note",payload.note));return root;
}
