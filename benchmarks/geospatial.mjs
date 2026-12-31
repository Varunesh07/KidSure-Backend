import mongoose from 'mongoose'
import assert from 'node:assert/strict'
import { performance } from 'node:perf_hooks'

const { MongoClient, ObjectId } = mongoose.mongo
const size = Number(process.env.BENCH_SIZE)
const runId = process.env.BENCH_RUN_ID
assert([1000, 10000, 100000].includes(size))
assert(/^[a-f0-9]{12}$/.test(runId))
const name = 'kidsure_geo_bench_' + runId + '_' + size
const client = new MongoClient('mongodb://mongo:27017/?replicaSet=kidsure-rs', { serverSelectionTimeoutMS: 5000 })
const visibility = { status: 'approved', isActive: { $ne: false } }
const centers = [[80.2707,13.0827],[76.9558,11.0168],[78.1198,9.9252],[78.7047,10.7905],[78.146,11.6643]]
const seed = 20261231
let state = seed
function random() {
  state = (Math.imul(1664525, state) + 1013904223) >>> 0
  return state / 4294967296
}
const rad = Math.PI / 180
let earthRadius = 6378100
function distance(a,b) {
  const h = Math.sin((b[1]-a[1])*rad/2)**2 + Math.cos(a[1]*rad)*Math.cos(b[1]*rad)*Math.sin((b[0]-a[0])*rad/2)**2
  return 2 * earthRadius * Math.asin(Math.sqrt(Math.min(1,Math.max(0,h))))
}
function row(i) {
  const center = centers[i % centers.length]
  const coordinates = [center[0]+(random()-.5)*1.2,center[1]+(random()-.5)*1.2]
  return {
    _id: new ObjectId(i.toString(16).padStart(24,'0')),
    name: 'Synthetic hospital '+i, address: 'Synthetic address '+i,
    district: ['Chennai','Coimbatore','Madurai','Tiruchirappalli','Salem'][i%5],
    location: {type:'Point',coordinates}, categories: ['General','Paediatric'],
    phone: null, coverImage: '', is24x7: i%2===0, isEmergency: i%3===0,
    operatingHours: ['Monday','Tuesday','Wednesday','Thursday','Friday','Saturday','Sunday'].map(day=>({day,openTime:'08:00',closeTime:'21:00',isOpen:true})),
    status: i%5===0 ? 'pending' : 'approved',
    ...(i%11===0 ? {} : {isActive:i%7!==0}),
    createdAt:new Date('2026-01-01T00:00:00Z'), updatedAt:new Date('2026-01-01T00:00:00Z')
  }
}
const near = (c,origin,radius) => c.find({...visibility,location:{$near:{$geometry:{type:'Point',coordinates:origin},$maxDistance:radius}}}).limit(20)
const scan = c => c.find(visibility).hint({$natural:1})
async function brute(c,origin,radius) {
  const start = performance.now()
  const docs = await scan(c).toArray()
  const fetched = performance.now()
  const matches = docs.map(doc=>({doc,d:distance(origin,doc.location.coordinates)})).filter(x=>x.d<=radius).sort((a,b)=>a.d-b.d).slice(0,20)
  const end = performance.now()
  return {matches, total:end-start,fetch:fetched-start,compute:end-fetched}
}
const geo = (c,origin,radius) => c.aggregate([{$geoNear:{near:{type:'Point',coordinates:origin},distanceField:'meters',spherical:true,maxDistance:radius,query:visibility}},{$limit:20}]).toArray()
async function validate(c,origin,radius) {
  const indexed = await near(c,origin,radius).toArray()
  const baseline = (await brute(c,origin,radius)).matches
  const measured = await geo(c,origin,radius)
  const ids = docs=>docs.map(x=>String(x._id))
  assert.deepEqual(ids(indexed),ids(baseline.map(x=>x.doc)))
  assert.deepEqual(ids(indexed),ids(measured))
  const errors = measured.map((x,i)=>Math.abs(x.meters-baseline[i].d))
  const maxError = Math.max(0,...errors)
  assert(maxError<0.01)
  assert(measured.every(x=>x.meters<=radius+0.01))
  return {count:indexed.length,maxErrorMeters:maxError,ids:ids(indexed)}
}
function summarize(samples) {
  const s = [...samples].sort((a,b)=>a-b)
  return {min:s[0],median:(s[(s.length-1)>>1]+s[s.length>>1])/2,p95:s[Math.ceil(.95*s.length)-1],max:s.at(-1)}
}
async function explain(cursor) {
  const e = await cursor.explain('executionStats')
  const stages = []
  function walk(x) {
    if (!x || typeof x!=='object') return
    if(x.stage) stages.push({stage:x.stage,...(x.indexName?{indexName:x.indexName}:{})})
    for(const v of Object.values(x)) walk(v)
  }
  walk(e.queryPlanner.winningPlan)
  const {nReturned,totalKeysExamined,totalDocsExamined,executionTimeMillis}=e.executionStats
  return {stages,nReturned,totalKeysExamined,totalDocsExamined,executionTimeMillis}
}
async function main() {
  await client.connect()
  const db=client.db(name)
  const marker=db.collection('benchmark_marker')
  const listed=async()=> (await client.db('admin').admin().listDatabases({nameOnly:true})).databases.map(d=>d.name)
  if(process.env.BENCH_ACTION==='cleanup') {
    const m=await marker.findOne({_id:runId})
    assert(m && m.size===size && m.purpose==='synthetic-geospatial-benchmark')
    assert.equal(await db.collection('hospitals').countDocuments(),size)
    assert.deepEqual((await db.listCollections({}, {nameOnly:true}).toArray()).map(x=>x.name).sort(),['benchmark_marker','boundary','hospitals'])
    await db.dropDatabase()
    assert(!(await listed()).includes(name))
    console.log(JSON.stringify({database:name,removed:true}))
    return
  }
  assert(!(await listed()).includes(name),'Database already exists')
  await marker.insertOne({_id:runId,size,purpose:'synthetic-geospatial-benchmark'})
  const c=db.collection('hospitals')
  for(let i=0;i<size;i+=1000) await c.insertMany(Array.from({length:Math.min(1000,size-i)},(_,j)=>row(i+j+1)))
  await c.createIndex({location:'2dsphere'})
  await c.createIndex({district:1})
  const f=db.collection('boundary')
  await f.createIndex({location:'2dsphere'})
  const origin=[77,11]
  const point=(id,meters,extra={})=>({_id:id,status:'approved',location:{type:'Point',coordinates:[origin[0],origin[1]+meters/earthRadius/rad]},...extra})
  await f.insertMany([point('calibration',1000),point('inside',999),point('outside',1001),point('disabled',500,{isActive:false}),point('pending',400,{status:'pending'}),point('legacy',250)])
  const calibrated=(await geo(f,origin,2000)).find(x=>x._id==='calibration').meters
  earthRadius*=calibrated/1000
  const edge=await validate(f,origin,999.5)
  assert.deepEqual(edge.ids,['legacy','inside'])
  const expanded=await validate(f,origin,1000.5)
  assert.deepEqual(expanded.ids,['legacy','inside','calibration'])
  const boundary=await validate(f,origin,calibrated)
  const zero=await validate(f,[80,13],100)
  assert.equal(zero.count,0)
  const scenarios=[]
  for(const [city,origin] of [['Chennai',centers[0]],['Coimbatore',centers[1]]]) {
    for(const radius of [10000,50000]) {
      scenarios.push({city,origin,radius,correctness:await validate(c,origin,radius)})
    }
  }
  for(const s of scenarios) {
    console.error('Benchmark '+size+' '+s.city+' '+s.radius)
    const {origin,radius}=s
    s.indexExplain=await explain(near(c,origin,radius))
    s.scanExplain=await explain(scan(c))
    const indexed=[],baseline=[],fetch=[],compute=[]
    async function a() {const t=performance.now();await near(c,origin,radius).toArray();return performance.now()-t}
    async function b() {return brute(c,origin,radius)}
    for(let i=0;i<3;i++){await a();await b()}
    for(let i=0;i<30;i++){
      let x,y
      if(i%2===0){x=await a();y=await b()}else{y=await b();x=await a()}
      indexed.push(x);baseline.push(y.total);fetch.push(y.fetch);compute.push(y.compute)
    }
    s.samples={indexed,baseline,fetch,compute}
    s.stats=Object.fromEntries(Object.entries(s.samples).map(([k,v])=>[k,summarize(v)]))
    s.speedup=s.stats.baseline.median/s.stats.indexed.median
  }
  const stats=await db.command({collStats:'hospitals'})
  console.log(JSON.stringify({status:'complete',database:name,size,seed,earthRadius,calibrated,correctness:{edge,expanded,boundary,zero},mongoVersion:(await db.command({buildInfo:1})).version,nodeVersion:process.version,mongooseVersion:mongoose.version,eligible:await c.countDocuments(visibility),indexedDocuments:await c.countDocuments({'location.type':'Point'}),indexes:await c.indexes(),storage:{dataBytes:stats.size,storageBytes:stats.storageSize,indexBytes:stats.totalIndexSize},scenarios}))
}
try {await main()} finally {await client.close()}
