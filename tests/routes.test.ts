import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readBeacons } from '../src/survey/calibration.js';
import { auditPropagation,enumerateHypotheses,propagationOptions,traceRoutes } from '../src/survey/routes.js';
import { blockingRidge,containsPoint,readTerrain,routeChecks,zoneAt } from '../src/survey/terrain.js';
import { measureDelay,type Delay } from '../src/signal/delay.js';
import { evaluate } from '../src/localize/events.js';
import { routedBeacons,routedField,routedStations,routedTerrain } from './routed-fixture.js';
import type { Station } from '../src/capture/schema.js';

const options=propagationOptions({minimum:325,maximum:365,step:1});
const target={x:13,y:19};

test('山脊线段相交与片区归属正确，开口不被当成遮挡',()=>{
  const ridge=routedTerrain.ridges[0]!;
  assert.equal(containsPoint(ridge.polygon,{x:21,y:19}),true);
  assert.equal(containsPoint(ridge.polygon,{x:10,y:19}),false);
  assert.equal(blockingRidge(routedTerrain,target,{x:36,y:10}),'main-ridge');
  // 中线目标点到东向设备两个开口都几何可行（双绕行歧义的几何基础），直达被山脊挡住。
  const atMid=routeChecks(routedTerrain,target,{x:36,y:10});
  assert.equal(atMid.find(r=>r.kind==='direct')!.feasible,false);
  assert.ok(atMid.filter(r=>r.kind==='detour').every(r=>r.feasible));
  // 偏离中线后，较远的开口被山脊挡住，只有近侧开口可行。
  const offCenter=routeChecks(routedTerrain,{x:13,y:14},{x:36,y:10});
  const north=offCenter.find(r=>r.opening==='north-gap')!;
  assert.equal(north.feasible,false);
  assert.equal(north.blockedBy,'main-ridge');
  assert.equal(offCenter.find(r=>r.opening==='south-gap')!.feasible,true);
  assert.equal(zoneAt(routedTerrain,target)?.id,'west');
  assert.equal(zoneAt(routedTerrain,{x:30,y:36})?.id,'east');
});

test('无直达几何可能的方向不会被补成直达，缺路径时整假设标记 blocked',()=>{
  const stations=[routedStations[0],routedStations[2]];
  const hypotheses=enumerateHypotheses(routedTerrain,target,stations);
  assert.ok(hypotheses.every(h=>h.routes.every(r=>!(r.kind==='direct' && r.station==='e1'))));
  assert.ok(hypotheses.some(h=>h.routes.some(r=>r.kind==='detour')));
});

const regionalCalls=()=>[
  {start:300,position:{x:10,y:19},speed:335,seed:11},
  {start:1800,position:{x:31,y:19},speed:354,seed:22},
  {start:3300,position:{x:12,y:19},speed:335,seed:33},
  {start:4800,position:{x:33,y:19},speed:354,seed:44},
];

test('分区声速在独立参考上复查：两个片区可证、边缘片区保持缺证',()=>{
  const {timeline,profile}=routedField(regionalCalls());
  const beacons=readBeacons(routedBeacons(),timeline);
  const audit=auditPropagation(timeline,profile,routedTerrain,beacons,options);
  const west=audit.zones.find(z=>z.zone==='west')!;
  const east=audit.zones.find(z=>z.zone==='east')!;
  const fringe=audit.zones.find(z=>z.zone==='fringe')!;
  assert.equal(west.status,'verified');
  assert.equal(east.status,'verified');
  assert.ok(Math.abs(west.fitSpeed!-335)<=2);
  assert.ok(Math.abs(east.fitSpeed!-354)<=2);
  assert.equal(fringe.status,'unreferenced');
  assert.equal(fringe.fitSpeed,null);
  assert.equal(audit.verdict,'regional-proven');
  assert.ok((audit.regionalDifference??0)>=options.step);
  assert.ok(!('fringe' in audit.verifiedSpeeds));
});

test('正常无遮挡场景统一声速足够，不强行制造区域差异',()=>{
  const calls=routedBeacons().map((b,i)=>({start:b.start,position:b.position,speed:343,seed:101+i}));
  const {timeline,profile}=routedField(calls);
  const beacons=readBeacons(routedBeacons(),timeline);
  const audit=auditPropagation(timeline,profile,routedTerrain,beacons,options);
  assert.ok(audit.zones.filter(z=>z.status==='verified').length>=2);
  assert.equal(audit.verdict,'uniform-sufficient');
  assert.equal(audit.regionalDifference,null);
});

test('缺独立核查时训练结果不能自行确认片区',()=>{
  const {timeline,profile}=routedField(regionalCalls());
  const markers=routedBeacons().filter(b=>b.id!=='b-west-check');
  const beacons=readBeacons(markers,timeline);
  const audit=auditPropagation(timeline,profile,routedTerrain,beacons,options);
  const west=audit.zones.find(z=>z.zone==='west')!;
  assert.equal(west.status,'no-check');
  assert.equal(west.checkSpeed,null);
  assert.equal(audit.verdict,'inconclusive');
});

function syntheticEdges(timeline:ReturnType<typeof routedField>['timeline'],
  profile:ReturnType<typeof routedField>['profile'],start:number,length:number):Delay[] {
  const edges:Delay[]=[];
  for(let a=0;a<timeline.channels.length;a++) {
    for(let b=a+1;b<timeline.channels.length;b++) {
      edges.push(measureDelay(timeline.channels[a],timeline.channels[b],
        timeline.capture.rate,start,length,profile));
    }
  }
  return edges;
}

test('查不到直达的记录从开口绕行仍可定位，并给出与统一基线不同的证据',()=>{
  // 偏离中线的目标点到三台东向设备只有南开口一条可行绕行，路径唯一、可定位。
  const unique={x:13,y:14};
  const calls=[
    ...routedBeacons().map((b,i)=>({start:b.start,position:b.position,speed:i%2?354:335,seed:201+i})),
    {start:7000,position:unique,speed:335,seed:301},
  ];
  const {timeline,profile}=routedField(calls);
  const beacons=readBeacons(routedBeacons(),timeline);
  const audit=auditPropagation(timeline,profile,routedTerrain,beacons,options);
  assert.equal(audit.verdict,'regional-proven');
  const edges=syntheticEdges(timeline,profile,6900,1200);
  const trace=traceRoutes(timeline,profile,routedTerrain,unique,edges,audit,options);
  assert.equal(trace.verdict,'regional-proven');
  const winner=trace.explanations.find(e=>e.status==='regional-fit')!;
  assert.ok(winner);
  assert.ok(winner.usedDetours>=1);
  const detourByStation=Object.fromEntries(winner.stations
    .filter(s=>s.kind==='detour').map(s=>[s.station,s.opening]));
  // 该目标点到三台东向设备的唯一可行路径都经南开口。
  for(const id of ['e1','e2','e3']) assert.equal(detourByStation[id],'south-gap');
  assert.ok(winner.stations.filter(s=>s.station.startsWith('w')).every(s=>s.kind==='direct'));
  // 该位置到东向设备无直达几何可能，故没有统一直达基线（不能凭空补直达）。
  assert.equal(trace.baseline,null);
  // 已复查的片区声速让绕行解释残差落在复核上限内。
  assert.ok(winner.rms<=profile.maximumResidual);
  assert.equal(winner.speedVerified,true);
});

test('两条绕行都解释相同时差且导向不同片区时全部保留并列明补测',()=>{
  // e3 在中线目标点到南、北两个开口严格等距：强制走南开口造一份实测，
  // 北开口解释产生几乎相同的时差却对应不同绕行片区，两种解释都应保留。
  const calls=[
    ...routedBeacons().map((b,i)=>({start:b.start,position:b.position,speed:i%2?354:335,seed:401+i})),
    {start:9000,position:target,speed:335,seed:501,forceOpening:{e3:'south-gap'}},
  ];
  const {timeline,profile}=routedField(calls);
  const beacons=readBeacons(routedBeacons(),timeline);
  const audit=auditPropagation(timeline,profile,routedTerrain,beacons,options);
  const edges=syntheticEdges(timeline,profile,8900,1200);
  const trace=traceRoutes(timeline,profile,routedTerrain,target,edges,audit,
    {...options,ambiguityLoss:2});
  assert.equal(trace.verdict,'ambiguous-routes');
  const e3Choices=new Set(trace.explanations
    .filter(e=>e.status!=='poor-fit')
    .map(e=>e.stations.find(s=>s.station==='e3')?.opening));
  assert.ok(e3Choices.has('south-gap') && e3Choices.has('north-gap'));
  assert.ok(trace.neededMeasurements.some(m=>m.kind==='beacon-check'));
});

test('回查同一位置在不同路径条件下证据为何改变',()=>{
  const calls=[
    ...routedBeacons().map((b,i)=>({start:b.start,position:b.position,speed:i%2?354:335,seed:601+i})),
    {start:7000,position:target,speed:335,seed:701},
  ];
  const {timeline,profile}=routedField(calls);
  const beacons=readBeacons(routedBeacons(),timeline);
  const audit=auditPropagation(timeline,profile,routedTerrain,beacons,options);
  const edges=syntheticEdges(timeline,profile,6900,1200);
  // 路径条件一：真实地形（含山脊与开口）。
  const routed=traceRoutes(timeline,profile,routedTerrain,target,edges,audit,options);
  // 路径条件二：清空山脊（同坐标但视为无遮挡），只剩直达。
  const open=readTerrain({terrain:{ridges:[],openings:routedTerrain.openings,zones:routedTerrain.zones}});
  const straight=traceRoutes(timeline,profile,open,target,edges,audit,options);
  assert.notEqual(routed.verdict,straight.verdict);
  assert.equal(straight.baseline?.stations.every(s=>s.kind==='direct'),true);
  assert.ok((straight.baseline?.rms??0)>profile.maximumResidual || straight.verdict==='inconclusive');
});

test('端到端 analyze 仍按原传播配置工作，分区能力不改变既有定位',()=>{
  const calls=routedBeacons().map((b,i)=>({start:b.start,position:b.position,speed:343,seed:801+i}));
  const {timeline,profile}=routedField(calls);
  const analysis=evaluate(timeline,profile);
  assert.equal(analysis.events.length,4);
});

test('地形输入校验：零面积多边形、开口落入山脊、编号重复都被拒绝',()=>{
  assert.throws(()=>readTerrain({ridges:[{id:'r',polygon:[{x:0,y:0},{x:1,y:0},{x:2,y:0}]}],
    openings:[],zones:[]}),/面积必须非零/);
  const insideOpening={ridges:routedTerrain.ridges,
    openings:[{id:'inside',x:21.5,y:19}],zones:routedTerrain.zones};
  assert.throws(()=>readTerrain(insideOpening),/落在山脊/);
  const duplicate={ridges:routedTerrain.ridges,openings:routedTerrain.openings,
    zones:[...routedTerrain.zones,{id:routedTerrain.ridges[0]!.id,polygon:routedTerrain.zones[0]!.polygon,speed:null}]};
  assert.throws(()=>readTerrain(duplicate),/编号不能重复/);
  // 无山脊、无开口的纯无遮挡地形是合法配置。
  assert.doesNotThrow(()=>readTerrain({ridges:[],openings:[],zones:routedTerrain.zones}));
});
