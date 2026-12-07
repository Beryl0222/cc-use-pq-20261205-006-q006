import { compareIds, integer, real,
  type Point, type Profile, type Station } from '../capture/schema.js';
import type { Timeline } from '../capture/timeline.js';
import { measureDelay, type Delay } from '../signal/delay.js';
import { quantile } from '../signal/spectrum.js';
import { huber } from '../localize/geometry.js';
import type { Beacon } from './calibration.js';
import { centroid, feasibleRoutes, routeChecks, zoneAt,
  type RouteRef, type Terrain, type Zone } from './terrain.js';

export interface PropagationOptions {
  minimum:number;
  maximum:number;
  step:number;
  minimumFit:number;
  maximumError:number;
  ambiguityLoss:number;
}

export function propagationOptions(input:Partial<PropagationOptions>={}):PropagationOptions {
  const minimum=real(input.minimum??325,'minimum',290,400);
  const maximum=real(input.maximum??365,'maximum',minimum,400);
  const step=real(input.step??1,'step',.25,20);
  return {minimum,maximum,step,
    minimumFit:integer(input.minimumFit??1,'minimumFit',1,20),
    maximumError:real(input.maximumError??3,'maximumError',.1,20),
    ambiguityLoss:real(input.ambiguityLoss??.32,'ambiguityLoss',0,1000)};
}

interface StationRoute extends RouteRef {
  station:string;
}

/** 一种全站路径解释：每台参与设备都必须有几何上成立的路径。 */
export interface RouteHypothesis {
  key:string;
  routes:StationRoute[];
  blocked:boolean;
  blockedStations:{station:string;blockedBy:string}[];
}

function speedFor(terrain:Terrain,source:Point,verified:ReadonlyMap<string,number>,fallback:number):
  {speed:number;zone:string|null;verified:boolean} {
  const zone=zoneAt(terrain,source);
  if(!zone) return {speed:fallback,zone:null,verified:false};
  const known=verified.get(zone.id);
  if(known!==undefined) return {speed:known,zone:zone.id,verified:true};
  if(zone.speed!==null) return {speed:zone.speed,zone:zone.id,verified:false};
  return {speed:fallback,zone:zone.id,verified:false};
}

function travelTime(route:RouteRef,speed:number):number {
  return route.length/speed;
}

/** 枚举源点到一组设备的全部完整路径假设；任一设备无可行路径则该假设标记 blocked。 */
export function enumerateHypotheses(terrain:Terrain,source:Point,stations:readonly Station[]):RouteHypothesis[] {
  const perStation=stations.map(station=>({station:station.id,
    routes:feasibleRoutes(terrain,source,station),
    checks:routeChecks(terrain,source,station)}));
  const blockedStations=perStation
    .filter(row=>row.routes.length===0)
    .map(row=>({station:row.station,blockedBy:row.checks[0]?.blockedBy??'未知'}));
  if(blockedStations.length) {
    return [{key:'blocked',routes:[],blocked:true,blockedStations}];
  }
  let combos:StationRoute[][]=[[]];
  for(const row of perStation) {
    const next:StationRoute[][]=[];
    for(const partial of combos) {
      for(const route of row.routes) {
        next.push([...partial,{...route,station:row.station}]);
      }
    }
    combos=next;
  }
  const directOnly=combos.length===1 && combos[0].every(route=>route.kind==='direct');
  return combos.map((routes,index)=>({
    key:directOnly?'direct':(routes.every(route=>route.kind==='direct')?'direct':'hypothesis-'+index),
    routes,blocked:false,blockedStations:[],
  })).sort((a,b)=>hypothesisOrder(a,b));
}

function hypothesisOrder(a:RouteHypothesis,b:RouteHypothesis):number {
  const detours=(h:RouteHypothesis)=>h.routes.filter(route=>route.kind==='detour').length;
  return detours(a)-detours(b) || totalLength(a)-totalLength(b) || a.key.localeCompare(b.key);
}

function totalLength(hypothesis:RouteHypothesis):number {
  return hypothesis.routes.reduce((sum,route)=>sum+route.length,0);
}

export interface PairEvidence {
  pair:string;
  left:string;
  right:string;
  observed:number|null;
  expected:number;
  residual:number|null;
  weight:number;
  measured:boolean;
}

export interface ScoredHypothesis {
  key:string;
  routes:StationRoute[];
  usedDetours:number;
  zone:string|null;
  speed:number;
  speedVerified:boolean;
  rms:number;
  maximum:number;
  loss:number;
  pairs:number;
  supported:number;
  pairEvidence:PairEvidence[];
}

function expectedLag(left:StationRoute,right:StationRoute,speed:number,rate:number):number {
  return (travelTime(right,speed)-travelTime(left,speed))*rate;
}

function scoreHypothesis(hypothesis:RouteHypothesis,edges:Delay[],stations:readonly Station[],
  rate:number,speed:number,zone:string|null,speedVerified:boolean,cutoff:number):ScoredHypothesis {
  const byStation=new Map(hypothesis.routes.map(route=>[route.station,route]));
  const ids=new Set(stations.map(station=>station.id));
  const pairEvidence:PairEvidence[]=[];
  let squares=0,weight=0,loss=0,maximum=0,supported=0,count=0;
  for(const edge of edges) {
    if(!ids.has(edge.left)||!ids.has(edge.right)) continue;
    const left=byStation.get(edge.left),right=byStation.get(edge.right);
    if(!left||!right) continue;
    const expected=expectedLag(left,right,speed,rate);
    const observed=edge.primary?.lag??null;
    const residual=observed===null?null:observed-expected;
    const w=edge.weight;
    if(observed!==null && w>0) {
      squares+=w*residual!*residual!;
      loss+=w*huber(residual!,cutoff);
      maximum=Math.max(maximum,Math.abs(residual!));
      weight+=w;
      count++;
      if(Math.abs(residual!)<=cutoff) supported++;
    }
    pairEvidence.push({pair:`${edge.left}/${edge.right}`,left:edge.left,right:edge.right,
      observed,expected,residual,weight:w,measured:observed!==null});
  }
  pairEvidence.sort((a,b)=>compareIds(a.pair,b.pair));
  return {key:hypothesis.key,routes:hypothesis.routes,
    usedDetours:hypothesis.routes.filter(route=>route.kind==='detour').length,
    zone,speed,speedVerified,
    rms:weight?Math.sqrt(squares/weight):Infinity,maximum,loss:weight?loss/weight:Infinity,
    pairs:count,supported,pairEvidence};
}

function measuredEdgesFor(timeline:Timeline,beacon:Beacon,profile:Profile):Delay[] {
  const edges:Delay[]=[];
  for(let a=0;a<timeline.channels.length;a++) {
    for(let b=a+1;b<timeline.channels.length;b++) {
      edges.push(measureDelay(timeline.channels[a],timeline.channels[b],timeline.capture.rate,
        beacon.start,beacon.length,profile));
    }
  }
  return edges;
}

function fitZoneSpeed(edges:Delay[],stations:readonly Station[],hypotheses:RouteHypothesis[],
  rate:number,cutoff:number,options:PropagationOptions,zone:Zone|null):
  {speed:number;hypothesis:ScoredHypothesis}|null {
  let best:{speed:number;hypothesis:ScoredHypothesis}|null=null;
  const count=1+Math.floor((options.maximum-options.minimum)/options.step+1e-10);
  const fallback=zone?.speed??343;
  for(let i=0;i<count;i++) {
    const speed=options.minimum+i*options.step;
    for(const hypothesis of hypotheses) {
      if(hypothesis.blocked) continue;
      const scored=scoreHypothesis(hypothesis,edges,stations,rate,speed,zone?.id??null,false,cutoff);
      if(!best || scored.loss<best.hypothesis.loss
        || (scored.loss===best.hypothesis.loss && Math.abs(speed-fallback)<Math.abs(best.speed-fallback))) {
        best={speed,hypothesis:scored};
      }
    }
  }
  return best;
}

export interface ZoneAudit {
  zone:string;
  fitReferences:string[];
  checkReferences:string[];
  declaredSpeed:number|null;
  fitSpeed:number|null;
  checkSpeed:number|null;
  status:'verified'|'rejected'|'no-fit'|'no-check'|'unreferenced';
  checkRms:number|null;
  baselineCheckRms:number|null;
  reason:string;
}

export interface FieldAudit {
  capture:string;
  source:string;
  verdict:'uniform-sufficient'|'regional-proven'|'inconclusive';
  reason:string;
  baselineSpeed:number;
  uniformCheckRms:number|null;
  zones:ZoneAudit[];
  verifiedSpeeds:Record<string,number>;
  regionalDifference:number|null;
}

function aggregateRms(rows:ScoredHypothesis[]):number|null {
  const values=rows.filter(row=>Number.isFinite(row.rms)).flatMap(row=>
    row.pairEvidence.filter(pair=>pair.measured && pair.residual!==null)
      .map(pair=>pair.weight*pair.residual!*pair.residual!));
  if(!values.length) return null;
  return Math.sqrt(values.reduce((a,b)=>a+b,0)/values.length);
}

/** 用每个片区各自的 fit 参考拟合声速，并在独立 check 参考上复查；未观测片区保持缺证。 */
export function auditPropagation(timeline:Timeline,profile:Profile,terrain:Terrain,
  beacons:Beacon[],options:PropagationOptions):FieldAudit {
  const stations=timeline.capture.stations;
  const rate=timeline.capture.rate;
  const cutoff=profile.maximumResidual;
  const zoneById=new Map(terrain.zones.map(zone=>[zone.id,zone]));
  const prepared=beacons.map(beacon=>{
    const zone=zoneAt(terrain,beacon.position);
    return {beacon,zone,edges:measuredEdgesFor(timeline,beacon,profile),
      hypotheses:enumerateHypotheses(terrain,beacon.position,stations)};
  });
  const audits:ZoneAudit[]=[];
  const verified=new Map<string,number>();
  for(const zone of terrain.zones) {
    const members=prepared.filter(row=>row.zone?.id===zone.id);
    const fit=members.filter(row=>row.beacon.use==='fit');
    const check=members.filter(row=>row.beacon.use==='check');
    const fitReferences=fit.map(row=>row.beacon.id);
    const checkReferences=check.map(row=>row.beacon.id);
    const base={zone:zone.id,fitReferences,checkReferences,declaredSpeed:zone.speed};
    if(!members.length) {
      audits.push({...base,fitSpeed:null,checkSpeed:null,status:'unreferenced',
        checkRms:null,baselineCheckRms:null,reason:'该片区没有任何参考声，不能凭空补证'});
      continue;
    }
    const fitScored=fit.map(row=>({row,best:fitZoneSpeed(row.edges,stations,row.hypotheses,
      rate,cutoff,options,zone)}));
    const usable=fitScored.filter(item=>item.best!==null && item.best!.hypothesis.pairs>=options.minimumFit);
    if(!usable.length) {
      audits.push({...base,fitSpeed:null,checkSpeed:null,status:'no-fit',
        checkRms:null,baselineCheckRms:null,reason:'训练参考的有效成对时差不足'});
      continue;
    }
    const fitSpeed=quantile(usable.map(item=>item.best!.speed),.5);
    if(!check.length) {
      audits.push({...base,fitSpeed,checkSpeed:null,status:'no-check',
        checkRms:null,baselineCheckRms:null,reason:'缺少独立核查参考，训练结果不能自行确认片区'});
      continue;
    }
    const checkScored=check.map(row=>{
      const hypotheses=row.hypotheses.filter(h=>!h.blocked).map(h=>
        scoreHypothesis(h,row.edges,stations,rate,fitSpeed,zone.id,true,cutoff));
      hypotheses.sort((a,b)=>a.loss-b.loss);
      const uniform=row.hypotheses.filter(h=>!h.blocked).map(h=>
        scoreHypothesis(h,row.edges,stations,rate,profile.speed,zone.id,false,cutoff))
        .sort((a,b)=>a.loss-b.loss);
      return {regional:hypotheses[0],uniform:uniform[0]};
    });
    const regionalRms=aggregateRms(checkScored.map(item=>item.regional));
    const uniformRms=aggregateRms(checkScored.map(item=>item.uniform));
    const passed=regionalRms!==null && regionalRms<=options.maximumError
      && checkScored.every(item=>item.regional.maximum<=options.maximumError);
    if(!passed) {
      audits.push({...base,fitSpeed,checkSpeed:fitSpeed,status:'rejected',
        checkRms:regionalRms,baselineCheckRms:uniformRms,
        reason:'独立核查残差超过上限，片区声速不被参考支持'});
      continue;
    }
    verified.set(zone.id,fitSpeed);
    audits.push({...base,fitSpeed,checkSpeed:fitSpeed,status:'verified',
      checkRms:regionalRms,baselineCheckRms:uniformRms,
      reason:'独立核查参考上的残差满足复核上限'});
  }
  // 未落在任何分区的参考仍可用于统一声速基线，但不能确认分区。
  // 每个参考只取残差最低的路径假设作为统一声速基线，避免把明显劣解计入。
  const loose=prepared.filter(row=>row.zone===null);
  const uniformChecks=[...prepared.filter(row=>row.beacon.use==='check'),...loose];
  const uniformRows=uniformChecks.map(row=>{
    const scored=row.hypotheses.filter(h=>!h.blocked).map(h=>
      scoreHypothesis(h,row.edges,stations,rate,profile.speed,null,false,cutoff));
    return scored.sort((a,b)=>a.loss-b.loss)[0];
  }).filter((row):row is ScoredHypothesis=>row!==undefined);
  const uniformCheckRms=aggregateRms(uniformRows);
  const verifiedZones=audits.filter(a=>a.status==='verified');
  const speeds=verifiedZones.map(a=>a.fitSpeed!);
  const rawDifference=speeds.length>=2?Math.max(...speeds)-Math.min(...speeds):null;
  // 差值不超过一个搜索步长时，分区声速在当前分辨率下不可区分。
  const regionalDifference=rawDifference!==null && rawDifference>options.step?rawDifference:null;
  const uniformPasses=uniformCheckRms!==null && uniformCheckRms<=options.maximumError;
  let verdict:FieldAudit['verdict'];
  let reason:string;
  // 统一声速本就达标时，没有证据表明需要分区，优先判 uniform-sufficient。
  if(uniformPasses) {
    verdict='uniform-sufficient';
    reason='无遮挡与各参考在统一声速下残差达标，分区差异无可证证据';
  } else if(verifiedZones.length>=2 && regionalDifference!==null && regionalDifference>options.step) {
    const improves=verifiedZones.every(a=>a.baselineCheckRms===null
      || a.checkRms!<=a.baselineCheckRms+1e-10);
    if(improves) {
      verdict='regional-proven';
      reason='统一声速残差超标，且至少两个片区在独立参考上复查出可区分、更优的声速';
    } else {
      verdict='inconclusive';
      reason='分区声速未在核查参考上稳定优于统一声速，证据不足';
    }
  } else {
    verdict='inconclusive';
    reason='统一声速不达标且缺少足够的独立复查片区，必须等待补测';
  }
  return {capture:timeline.capture.id,source:timeline.signature,verdict,reason,
    baselineSpeed:profile.speed,uniformCheckRms,
    zones:audits,verifiedSpeeds:Object.fromEntries(verified),
    // 只有在统一声速不足、区域差异真正改变结论时才报告该差值。
    regionalDifference:verdict==='regional-proven'?regionalDifference:null};
}

export interface RouteExplanation {
  key:string;
  status:'competing'|'uniform-fit'|'regional-fit'|'poor-fit';
  stations:StationRoute[];
  usedDetours:number;
  zone:string|null;
  speed:number;
  speedVerified:boolean;
  rms:number;
  maximum:number;
  supportedPairs:number;
  pairEvidence:PairEvidence[];
}

export interface BlockedStation {
  station:string;
  blockedBy:string;
}

export interface NeededMeasurement {
  kind:'beacon-fit'|'beacon-check';
  zone:string;
  near:Point;
  reason:string;
}

export interface RouteTrace {
  capture:string;
  source:string;
  target:Point;
  zone:string|null;
  verdict:'uniform-sufficient'|'regional-proven'|'ambiguous-routes'|'inconclusive';
  reason:string;
  baseline:RouteExplanation|null;
  explanations:RouteExplanation[];
  blockedStations:BlockedStation[];
  neededMeasurements:NeededMeasurement[];
}

/**
 * 对同一位置、同一组实测时差，比较统一直达与各绕行解释。
 * 不把无直达几何可能的方向补成直达；两条绕行都成立时全部保留并列明补测位置。
 */
export function traceRoutes(timeline:Timeline,profile:Profile,terrain:Terrain,target:Point,
  edges:Delay[],audit:FieldAudit,options:PropagationOptions):RouteTrace {
  const present=new Set<string>();
  for(const edge of edges) {present.add(edge.left);present.add(edge.right);}
  const stations=timeline.capture.stations.filter(station=>present.has(station.id));
  const rate=timeline.capture.rate;
  const cutoff=profile.maximumResidual;
  const hypotheses=enumerateHypotheses(terrain,target,stations);
  const zone=zoneAt(terrain,target);
  const verified=new Map(Object.entries(audit.verifiedSpeeds));
  const regional=speedFor(terrain,target,verified,profile.speed);
  const needed:NeededMeasurement[]=[];

  if(hypotheses[0].blocked) {
    return {capture:timeline.capture.id,source:timeline.signature,target,zone:zone?.id??null,
      verdict:'inconclusive',reason:'存在设备与该位置之间无任何几何可行路径，不能判位',
      baseline:null,explanations:[],blockedStations:hypotheses[0].blockedStations,
      neededMeasurements:suggestMeasurements(terrain,target,audit)};
  }

  const score=(hypothesis:RouteHypothesis,speed:number,speedVerified:boolean):ScoredHypothesis=>
    scoreHypothesis(hypothesis,edges,stations,rate,speed,zone?.id??null,speedVerified,cutoff);

  // 统一声速 + 直线（现有传播配置）基线。
  const direct=hypotheses.find(h=>h.routes.every(r=>r.kind==='direct'));
  let baseline:RouteExplanation|null=null;
  if(direct) {
    const scored=score(direct,profile.speed,false);
    baseline=toExplanation(scored,scored.rms<=cutoff?'uniform-fit':'poor-fit');
  }

  const regionalScored=hypotheses.map(h=>score(h,regional.speed,regional.verified));
  const bestLoss=Math.min(...regionalScored.map(s=>s.loss));
  const surviving=regionalScored.filter(s=>s.loss<=bestLoss+options.ambiguityLoss
    && Number.isFinite(s.loss));
  surviving.sort((a,b)=>a.loss-b.loss || b.usedDetours-a.usedDetours || a.key.localeCompare(b.key));

  // 按分离口径把相近解释归并，保留不同绕行片区。
  const explanations:RouteExplanation[]=[];
  for(const candidate of surviving) {
    const sameOpening=explanations.find(kept=>sameRouteFamily(kept,candidate));
    if(sameOpening) continue;
    const good=candidate.maximum<=cutoff && candidate.rms<=cutoff;
    explanations.push(toExplanation(candidate,
      good?(regional.verified?'regional-fit':'poor-fit'):'poor-fit'));
    if(explanations.length===6) break;
  }

  const competing=explanations.filter(e=>e.status!=='poor-fit');
  const directFits=baseline && baseline.rms<=cutoff;
  let verdict:RouteTrace['verdict'];
  let reason:string;
  if(zone && !regional.verified) {
    verdict='inconclusive';
    reason=`片区 ${zone.id} 没有可在独立参考上复查的声速，绕行解释只能列为待证`;
    needed.push(...suggestMeasurements(terrain,target,audit));
  } else if(competing.length>=2) {
    verdict='ambiguous-routes';
    reason='两条绕行（或直达与绕行）都能解释相同时差，对应不同片区，需补测区分';
    needed.push(...suggestMeasurements(terrain,target,audit));
  } else if(competing.length===1 && competing[0].usedDetours>0) {
    verdict='regional-proven';
    reason=`绕行经 ${competing[0].stations.filter(r=>r.kind==='detour').map(r=>r.opening).join('、')} 的解释在已复查片区声速下成立`;
  } else if(directFits) {
    verdict='uniform-sufficient';
    reason='该位置在统一声速与直线路径下残差达标，沿用原传播配置即可';
  } else {
    verdict='inconclusive';
    reason='没有任何路径解释满足残差上限，证据不足，等待补测';
    needed.push(...suggestMeasurements(terrain,target,audit));
  }
  return {capture:timeline.capture.id,source:timeline.signature,target,zone:zone?.id??null,
    verdict,reason,baseline,explanations,blockedStations:[],neededMeasurements:needed};
}

function sameRouteFamily(a:RouteExplanation,b:ScoredHypothesis):boolean {
  if(a.stations.length!==b.routes.length) return false;
  const map=new Map(a.stations.map(r=>[r.station,`${r.kind}:${r.opening??'-'}`]));
  return b.routes.every(r=>map.get(r.station)===`${r.kind}:${r.opening??'-'}`);
}

function toExplanation(scored:ScoredHypothesis,status:RouteExplanation['status']):RouteExplanation {
  return {key:scored.key,status,stations:scored.routes,usedDetours:scored.usedDetours,
    zone:scored.zone,speed:scored.speed,speedVerified:scored.speedVerified,
    rms:scored.rms,maximum:scored.maximum,supportedPairs:scored.supported,
    pairEvidence:scored.pairEvidence};
}

function suggestMeasurements(terrain:Terrain,target:Point,report:FieldAudit):NeededMeasurement[] {
  const zone=zoneAt(terrain,target);
  const suggestions:NeededMeasurement[]=[];
  const here=zone?.id;
  if(here) {
    const state=report.zones.find(row=>row.zone===here);
    if(!state || state.status==='unreferenced' || state.status==='no-fit') {
      suggestions.push({kind:'beacon-fit',zone:here,near:centroid(zone!.polygon),
        reason:'该片区缺少训练参考声'});
    }
    if(!state || state.status==='unreferenced' || state.status==='no-check') {
      suggestions.push({kind:'beacon-check',zone:here,near:target,
        reason:'该片区缺少独立核查参考声'});
    }
  }
  // 在每个可绕行开口附近补一个参考，用于区分相互竞争的绕行解释。
  for(const opening of terrain.openings) {
    suggestions.push({kind:'beacon-check',zone:here??'开口附近',near:{x:opening.x,y:opening.y},
      reason:`在开口 ${opening.id} 附近补测可固定该绕行路径的时差`});
  }
  return suggestions;
}
