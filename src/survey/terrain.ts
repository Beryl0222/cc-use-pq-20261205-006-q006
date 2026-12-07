import { array, compareIds, expect, identifier, object, point, real,
  type Point } from '../capture/schema.js';

export interface Ridge {
  id:string;
  polygon:Point[];
}

export interface Opening {
  id:string;
  x:number;
  y:number;
}

export interface Zone {
  id:string;
  polygon:Point[];
  speed:number|null;
}

export interface Terrain {
  ridges:Ridge[];
  openings:Opening[];
  zones:Zone[];
}

export interface RouteRef {
  kind:'direct'|'detour';
  opening:string|null;
  length:number;
}

export interface RouteCheck extends RouteRef {
  feasible:boolean;
  blockedBy:string|null;
}

function onSegment(a:Point,b:Point,p:Point):boolean {
  return Math.min(a.x,b.x)-1e-9<=p.x && p.x<=Math.max(a.x,b.x)+1e-9
    && Math.min(a.y,b.y)-1e-9<=p.y && p.y<=Math.max(a.y,b.y)+1e-9;
}

function orientation(a:Point,b:Point,c:Point):number {
  const value=(b.y-a.y)*(c.x-b.x)-(b.x-a.x)*(c.y-b.y);
  return Math.abs(value)<1e-9 ? 0:(value>0?1:-1);
}

function segmentsCross(p1:Point,p2:Point,p3:Point,p4:Point):boolean {
  const o1=orientation(p1,p2,p3),o2=orientation(p1,p2,p4);
  const o3=orientation(p3,p4,p1),o4=orientation(p3,p4,p2);
  if(o1!==o2 && o3!==o4) return true;
  if(o1===0 && onSegment(p1,p2,p3)) return true;
  if(o2===0 && onSegment(p1,p2,p4)) return true;
  if(o3===0 && onSegment(p3,p4,p1)) return true;
  if(o4===0 && onSegment(p3,p4,p2)) return true;
  return false;
}

export function containsPoint(polygon:Point[],p:Point):boolean {
  let inside=false;
  for(let i=0;i<polygon.length;i++) {
    const a=polygon[i],b=polygon[(i+1)%polygon.length];
    if((a.y>p.y)!==(b.y>p.y)) {
      const crossing=a.x+(p.y-a.y)*(b.x-a.x)/(b.y-a.y);
      if(p.x<crossing) inside=!inside;
    }
  }
  return inside;
}

function polygonArea(polygon:Point[]):number {
  let size=0;
  for(let i=0;i<polygon.length;i++) {
    const a=polygon[i],b=polygon[(i+1)%polygon.length];
    size+=a.x*b.y-a.y*b.x;
  }
  return Math.abs(size);
}

function readPolygon(value:unknown,path:string):Point[] {
  const polygon=array(value,path,3,32).map((entry,i)=>point(entry,`${path}[${i}]`));
  for(let i=0;i<polygon.length;i++) {
    const a=polygon[i],b=polygon[(i+1)%polygon.length];
    expect(a.x!==b.x || a.y!==b.y,path,'区域包含重复相邻顶点');
  }
  expect(polygonArea(polygon)>1e-8,path,'面积必须非零，坐标按边界顺序提供');
  return polygon;
}

export function readTerrain(input:unknown):Terrain {
  const root=object(input,'terrain');
  const ridges=array(root.ridges??[],'terrain.ridges',0,8).map((entry,i)=>{
    const path=`terrain.ridges[${i}]`;
    const row=object(entry,path);
    return {id:identifier(row.id,path+'.id'),polygon:readPolygon(row.polygon,path+'.polygon')};
  });
  const openings=array(root.openings??[],'terrain.openings',0,16).map((entry,i)=>{
    const path=`terrain.openings[${i}]`;
    const row=object(entry,path);
    return {id:identifier(row.id,path+'.id'),
      x:real(row.x,path+'.x',-10000,10000),y:real(row.y,path+'.y',-10000,10000)};
  });
  const zones=array(root.zones??[],'terrain.zones',0,12).map((entry,i)=>{
    const path=`terrain.zones[${i}]`;
    const row=object(entry,path);
    return {id:identifier(row.id,path+'.id'),polygon:readPolygon(row.polygon,path+'.polygon'),
      speed:row.speed===undefined||row.speed===null?null:real(row.speed,path+'.speed',290,400)};
  });
  const ids=[...ridges.map(r=>r.id),...openings.map(o=>o.id),...zones.map(z=>z.id)];
  expect(new Set(ids).size===ids.length,'terrain','山脊、开口与分区编号不能重复');
  for(const opening of openings) {
    const ridge=ridges.find(item=>containsPoint(item.polygon,opening));
    expect(!ridge,'terrain.openings',`开口 ${opening.id} 落在山脊 ${ridge?.id??''} 内`);
  }
  return {ridges,openings,zones};
}

export function blockingRidge(terrain:Terrain,a:Point,b:Point):string|null {
  for(const ridge of terrain.ridges) {
    if(containsPoint(ridge.polygon,a) || containsPoint(ridge.polygon,b)) return ridge.id;
    const polygon=ridge.polygon;
    for(let i=0;i<polygon.length;i++) {
      if(segmentsCross(a,b,polygon[i],polygon[(i+1)%polygon.length])) return ridge.id;
    }
  }
  return null;
}

function directLength(a:Point,b:Point):number {
  return Math.hypot(a.x-b.x,a.y-b.y);
}

/** 枚举一个声源到一台设备的全部几何路径：直达与每个开口绕行，含不可行原因。 */
export function routeChecks(terrain:Terrain,source:Point,station:Point):RouteCheck[] {
  const direct=blockingRidge(terrain,source,station);
  const routes:RouteCheck[]=[{kind:'direct',opening:null,length:directLength(source,station),
    feasible:direct===null,blockedBy:direct}];
  for(const opening of terrain.openings) {
    const first=blockingRidge(terrain,source,opening);
    const second=first===null ? blockingRidge(terrain,opening,station):null;
    const blockedBy=first??second;
    routes.push({kind:'detour',opening:opening.id,
      length:directLength(source,opening)+directLength(opening,station),
      feasible:blockedBy===null,blockedBy});
  }
  return routes.sort((a,b)=>Number(a.kind==='detour')-Number(b.kind==='detour') || a.length-b.length
    || compareIds(a.opening??'',b.opening??''));
}

export function feasibleRoutes(terrain:Terrain,source:Point,station:Point):RouteRef[] {
  return routeChecks(terrain,source,station).filter(route=>route.feasible)
    .map(({kind,opening,length})=>({kind,opening,length}));
}

export function zoneAt(terrain:Terrain,p:Point):Zone|null {
  return terrain.zones.find(zone=>containsPoint(zone.polygon,p))??null;
}

export function centroid(polygon:Point[]):Point {
  let x=0,y=0;
  for(const p of polygon) {x+=p.x;y+=p.y;}
  return {x:x/polygon.length,y:y/polygon.length};
}
