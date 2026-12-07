import { readCapture,readProfile,type Station,type Block,type Point } from '../src/capture/schema.js';
import { Timeline } from '../src/capture/timeline.js';
import { feasibleRoutes,type Terrain } from '../src/survey/terrain.js';
import { chirpSignal,sampleNoise } from './fixture.js';

/**
 * 场地：一条南北走向的山脊把场地分成西侧（含西南）与东侧，
 * 山脊在南端与北端各留一个开口。西侧中部可从两个开口绕行，制造双解释。
 */
export const routedTerrain:Terrain={
  ridges:[{id:'main-ridge',polygon:[
    {x:20,y:12},{x:23,y:12},{x:23,y:26},{x:20,y:26},
  ]}],
  openings:[
    {id:'south-gap',x:21.5,y:10},
    {id:'north-gap',x:21.5,y:28},
  ],
  zones:[
    {id:'west',polygon:[{x:0,y:0},{x:20,y:0},{x:20,y:40},{x:0,y:40}],speed:null},
    {id:'east',polygon:[{x:23,y:0},{x:44,y:0},{x:44,y:40},{x:23,y:40}],speed:null},
    // 没有任何参考声的边缘片区：只能保持缺证，不能自动补直达或声速。
    {id:'fringe',polygon:[{x:0,y:34},{x:20,y:34},{x:20,y:40},{x:0,y:40}],speed:null},
  ],
};

export const routedStations:Station[]=[
  {id:'w1',x:7,y:10,offset:0,gain:1,region:'west'},
  {id:'w2',x:7,y:28,offset:0,gain:1,region:'west'},
  {id:'e1',x:36,y:10,offset:0,gain:1,region:'east'},
  {id:'e2',x:36,y:28,offset:0,gain:1,region:'east'},
  // 中线东站：到南、北两个开口等距，是双绕行歧义的关键观测点。
  {id:'e3',x:36,y:19,offset:0,gain:1,region:'east'},
];

const rate=4000;
const length=12000;

export interface RoutedCall {
  start:number;
  position:Point;
  speed:number;
  seed:number;
  /** 强制每个开口被选择的设备；缺省时取几何最短可行路径。 */
  forceOpening?:Record<string,string>;
  mute?:string[];
}

/** 按“源点→设备”的最短可行路径（直达或绕开口）计算传播时长并合成波形。 */
export function routedCapture(calls:RoutedCall[]) {
  const blocks:Block[]=routedStations.map((mic,i)=>{
    const sample=new Array<number|null>(length).fill(0);
    const next=sampleNoise(91+i);
    for(let t=0;t<length;t++) sample[t]=Math.round(next()*40);
    for(const call of calls) {
      if(call.mute?.includes(mic.id)) continue;
      const options=feasibleRoutes(routedTerrain,call.position,mic);
      const forced=call.forceOpening?.[mic.id];
      let route=options.find(r=>r.kind==='direct')??options[0];
      if(forced) {
        const picked=options.find(r=>r.opening===forced);
        if(picked) route=picked;
      }
      const travel=Math.round(route.length*rate/call.speed);
      for(let t=0;t<640;t++) {
        const index=call.start+travel+t;
        if(index>=0 && index<length) sample[index]=Math.round(sample[index]!+12000*chirpSignal(t,call.seed));
      }
    }
    return {station:mic.id,start:mic.offset,pcm:sample};
  });
  return {id:'ridge-study',rate,length,stations:routedStations,blocks};
}

export function routedProfile() {
  return {
    frame:256,hop:64,low:390,high:1450,quorum:3,minCoverage:.75,
    energyRatio:5,absoluteFloor:.00018,mergeGap:128,minimumFrames:2,
    speed:343,minimumPairs:3,maximumResidual:3.5,ambiguityLoss:.32,separation:9,episodeGap:800,
    search:{west:0,east:44,south:0,north:40,step:1,closures:[] as {west:number;east:number;south:number;north:number}[]},
  };
}

export function routedField(calls:RoutedCall[]) {
  const input=readCapture(routedCapture(calls));
  const timeline=new Timeline(input);
  return {input,timeline,profile:readProfile(routedProfile(),input)};
}

/** 四枚声标：west/east 各有 fit 与独立 check；fringe 无参考。时间窗互不重叠。 */
export function routedBeacons() {
  return [
    {id:'b-west-fit',position:{x:10,y:19},start:300,length:1000,use:'fit' as const},
    {id:'b-east-fit',position:{x:31,y:19},start:1800,length:1000,use:'fit' as const},
    {id:'b-west-check',position:{x:12,y:19},start:3300,length:1000,use:'check' as const},
    {id:'b-east-check',position:{x:33,y:19},start:4800,length:1000,use:'check' as const},
  ];
}