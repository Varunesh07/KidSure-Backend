// Run explicitly with a local mongod. Never reads the app's configured database.
import test from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import express from 'express'
import mongoose from 'mongoose'
import jwt from 'jsonwebtoken'
import User from '../models/User.js'
import Hospital from '../models/Hospital.js'
import hospitals from '../routes/hospitals.js'
import admin from '../routes/admin.js'

test('publication, ownership, stale decisions, rejection and correction', async t => {
  const dbName = 'kidsure_test_' + randomUUID().replaceAll('-', '')
  const port = Number(process.env.TEST_MONGO_PORT || 27017)
  await mongoose.connect('mongodb://127.0.0.1:' + port, { dbName, serverSelectionTimeoutMS: 4000 })
  t.after(async () => {
    try {
      if (mongoose.connection.name === dbName) await mongoose.connection.dropDatabase()
    } finally {
      await mongoose.disconnect()
    }
  })
  await Hospital.init()
  process.env.ACCESS_TOKEN_SECRET = randomUUID()
  const app = express()
  app.use(express.json())
  app.use('/hospitals', hospitals)
  app.use('/admin', admin)
  const server = app.listen(0, '127.0.0.1')
  t.after(() => server.close())
  await once(server, 'listening')
  const client = async role => {
    const u = await User.create({ name: 'QA', email: role + '@example.invalid', role, password: randomUUID() })
    const token = jwt.sign({ id: u._id }, process.env.ACCESS_TOKEN_SECRET)
    return async (path, body, method = body ? 'PUT' : 'GET') => {
      const r = await fetch('http://127.0.0.1:' + server.address().port + path, {
        method, headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      })
      return { code: r.status, data: await r.json() }
    }
  }
  const owner = await client('hospital_admin')
  const parent = await client('user')
  const reviewer = await client('superadmin')
  const created = await owner('/hospitals/submit', {
    name: 'Test Clinic', address: 'Original', district: 'Salem', coordinates: [77, 11], phone: '5550100', isEmergency: true,
  }, 'POST')
  assert.equal(created.code, 201)
  const id = created.data.hospital._id
  const detail = '/hospitals/' + id
  const edit = detail + '/edit'
  const approve = '/admin/approve/' + id
  const reject = '/admin/reject/' + id
  const queue = async () => (await reviewer('/admin/pending')).data.hospitals
  assert.equal((await parent(detail)).code, 404)
  assert.equal((await queue())[0].revision, 0)
  assert.equal((await reviewer(approve, { revision: 0 })).code, 200)
  assert.equal((await parent(detail + '?review=1')).code, 404)
  assert.equal((await parent(edit, { revision: 1, name: 'Other' })).code, 403)
  assert.equal((await owner(edit, { revision: 1, address: 'Original' })).code, 400)
  const draft = { revision: 1, address: 'Draft', isEmergency: false, coordinates: [78, 12] }
  const attempts = await Promise.all([owner(edit, draft), owner(edit, draft)])
  assert.deepEqual(attempts.map(r => r.code).sort(), [200, 409])
  const pending = (await queue())[0]
  assert.equal(pending.review.priority, true)
  assert.equal(pending.review.changes.address, 'Draft')
  assert.equal(pending.revision, 2)
  const checkPublished = async () => {
    const result = await parent('/hospitals/search?lng=77&lat=11')
    for (const h of [result.data[0], (await parent(detail)).data]) {
      assert.equal(h.address, 'Original')
      assert.equal(h.isEmergency, true)
      for (const key of ['review', 'history', 'revision', 'rejectionReason']) assert.ok(!(key in h))
    }
  }
  await checkPublished()
  assert.equal((await reviewer(reject, { revision: 2, reason: ' ' })).code, 400)
  assert.equal((await reviewer(reject, { revision: 2, reason: 'Correct street' })).code, 200)
  await checkPublished()
  const feedback = (await owner(detail + '?review=1')).data
  assert.equal(feedback.rejectionReason, 'Correct street')
  assert.equal(feedback.review.state, 'rejected')
  assert.equal((await owner(edit, { ...draft, revision: 3, address: 'Corrected' })).code, 200)
  assert.equal((await reviewer(approve, { revision: 2 })).code, 409)
  const decisions = await Promise.all([reviewer(approve, { revision: 4 }), reviewer(approve, { revision: 4 })])
  assert.deepEqual(decisions.map(r => r.code).sort(), [200, 409])
  const published = (await parent(detail)).data
  assert.equal(published.address, 'Corrected')
  assert.deepEqual(published.location.coordinates, [78, 12])
  assert.equal(published.isEmergency, false)
  assert.equal((await queue()).length, 0)
  const final = (await owner(detail + '?review=1')).data
  assert.equal(final.rejectionReason, '')
  assert.deepEqual(final.history.map(e => e.action),
    ['submitted', 'approved', 'submitted', 'rejected', 'submitted', 'approved'])

  // Simulate a listing imported before the review fields were introduced.
  await Hospital.collection.updateOne({ _id: new mongoose.Types.ObjectId(id) },
    { $unset: { revision: '', review: '', history: '' } })
  const legacy = (await owner(detail + '?review=1')).data
  assert.equal(legacy.revision, 0)
  assert.equal((await owner(edit, { revision: legacy.revision, phone: '5550101' })).code, 200)
  assert.equal((await parent(detail)).data.phone, '5550100')
  assert.equal((await reviewer(approve, { revision: 1 })).code, 200)
  assert.equal((await parent(detail)).data.phone, '5550101')
})
