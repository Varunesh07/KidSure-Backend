// Requires a local replica set for multi-collection transactions.
import test from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import express from 'express'
import mongoose from 'mongoose'
import jwt from 'jsonwebtoken'
import User from '../models/User.js'
import Hospital from '../models/Hospital.js'
import Rating from '../models/Rating.js'
import Boundary from '../models/Boundary.js'
import Symptom from '../models/Symptom.js'
import ManagementEvent from '../models/ManagementEvent.js'
import admin from '../routes/admin.js'
import hospitals from '../routes/hospitals.js'
import spatial from '../routes/spatial.js'
import symptoms from '../routes/symptoms.js'
import user from '../routes/user.js'
import ratings from '../routes/ratings.js'
import notifications from '../routes/notifications.js'

test('directory, visibility, approval, transaction rollback and deletion', async t => {
  const port = Number(process.env.TEST_MONGO_PORT || 27017)
  const dbName = 'kidsure_test_' + randomUUID().replaceAll('-', '')
  await mongoose.connect('mongodb://127.0.0.1:' + port, { dbName, serverSelectionTimeoutMS: 5000 })
  t.after(async () => {
    try {
      if (mongoose.connection.name === dbName) await mongoose.connection.dropDatabase()
    } finally {
      await mongoose.disconnect()
    }
  })
  await Promise.all([Hospital.init(), ManagementEvent.init(), Rating.init(), User.init()])
  process.env.ACCESS_TOKEN_SECRET = randomUUID()
  process.env.GROQ_API_KEY = ''
  const app = express()
  app.use(express.json())
  for (const [key, router] of Object.entries({ admin, hospitals, spatial, symptoms, user, ratings, notifications })) {
    app.use('/' + key, router)
  }
  const server = app.listen(0, '127.0.0.1')
  t.after(() => server.close())
  await once(server, 'listening')
  async function account(role) {
    const u = await User.create({ name: role, email: role + '@example.invalid', password: randomUUID(), role })
    const token = jwt.sign({ id: u._id }, process.env.ACCESS_TOKEN_SECRET)
    async function request(path, body, method = body ? 'PUT' : 'GET') {
      const response = await fetch('http://127.0.0.1:' + server.address().port + path, {
        method, headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
        body: JSON.stringify(body),
      })
      return { code: response.status, data: await response.json() }
    }
    request.id = u._id
    return request
  }
  const parent = await account('user')
  const owner = await account('hospital_admin')
  const root = await account('superadmin')
  const h = await Hospital.create({
    name: 'Test (A)', address: 'Test Street, Salem', district: 'Salem', phone: '5550100',
    status: 'approved', submittedBy: owner.id, categories: ['Paediatric'], isEmergency: true,
    location: { type: 'Point', coordinates: [77, 11] },
  })
  const id = h.id
  await User.updateOne({ _id: owner.id }, { managedHospital: h._id })
  await Hospital.collection.updateOne({ _id: h._id }, { $unset: { isActive: '', revision: '' } })
  await Hospital.insertMany(Array.from({ length: 21 }, (_, i) => ({
    name: i === 0 ? 'test (a)' : 'Test ' + i, address: h.address, submittedBy: root.id,
    location: { type: 'Point', coordinates: [78, 13] }, phone: '5550102',
  })))
  const detail = '/hospitals/' + id
  const disable = '/admin/disable/' + id
  const enable = '/admin/enable/' + id
  const remove = '/admin/delete/' + id
  const reason = 'Temporary closure'
  const point = '?lng=77&lat=11'
  await Boundary.create({
    name: 'QA', district: 'Salem',
    boundary: { type: 'Polygon', coordinates: [[[76, 10], [78, 10], [78, 12], [76, 12], [76, 10]]] },
  })
  const symptom = await Symptom.create({
    name: 'QA', category: 'Other', specialisationTags: [{ specialisation: 'Paediatric', weight: 4 }],
  })
  async function checkDiscovery(expected) {
    assert.equal((await parent('/hospitals/nearby' + point)).data.length, expected)
    assert.equal((await parent('/spatial/smart-nearby' + point)).data.count, expected)
    assert.equal((await parent('/spatial/within-boundary?district=Salem')).data.totalInside, expected)
    assert.equal((await parent('/spatial/boundary-count?district=Salem')).data.totalHospitals, expected)
    const matches = await parent('/symptoms/match', { symptomIds: [symptom.id], lng: 77, lat: 11 }, 'POST')
    assert.equal(matches.code, expected ? 200 : 404)
  }
  await checkDiscovery(1)
  assert.equal((await parent('/admin/all')).code, 403)
  assert.equal((await owner(disable, { revision: 0, reason })).code, 403)
  assert.equal((await root('/admin/all')).data.hospitals.length, 20)
  assert.equal((await root('/admin/all?page=2')).data.hospitals.length, 2)
  assert.equal((await root('/admin/all?duplicates=yes')).data.count, 2)
  const quality = (await root('/admin/quality')).data
  assert.equal(quality.counts.duplicates, 2)
  assert.equal(quality.counts.district, 21)
  assert.equal(quality.counts.ownership, 0)
  assert.equal((await root('/admin/quality/compare/' + id)).data.length, 2)
  assert.equal((await root('/admin/all?quality=district')).data.count, 21)
  assert.equal((await parent('/admin/quality')).code, 403)
  const warning = await owner('/hospitals/check-duplicates', {
    name: h.name, address: h.address, coordinates: [77, 11],
  }, 'POST')
  assert.equal(warning.code, 200)
  assert.equal(warning.data.sameAddress, 2)
  assert.equal(warning.data.nearby, 1)
  assert.equal((await root('/admin/all?q=(a)&district=salem&owner=hospital_admin&specialty=Paediatric&emergency=yes&active=yes&status=approved')).data.count, 1)
  assert.equal((await parent('/ratings/' + id, { stars: 4 }, 'POST')).code, 201)
  assert.equal((await parent('/user/saved/' + id, {}, 'POST')).code, 200)
  assert.equal((await owner(detail + '/edit', { revision: 0, phone: '5550101' })).code, 200)
  assert.equal((await root(disable, { revision: 1, reason: ' ' })).code, 400)
  assert.equal((await root(disable, { revision: 1, reason })).code, 200)
  assert.equal((await root('/admin/approve/' + id, { revision: 1 })).code, 409)
  assert.equal((await root('/admin/approve/' + id, { revision: 2 })).code, 200)
  assert.equal((await owner(detail + '?review=1')).data.disabledReason, reason)
  assert.equal((await owner(enable, { revision: 3 })).code, 403)
  assert.equal((await root('/admin/all?active=no')).data.count, 1)
  assert.equal((await parent(detail)).code, 404)
  await checkDiscovery(0)
  assert.equal((await parent('/user/saved')).data.length, 0)
  assert.equal((await parent('/hospitals/search' + point)).data.length, 0)
  assert.equal((await parent('/spatial/distances' + point)).data.count, 0)
  assert.equal((await parent('/spatial/radius-comparison' + point)).data.comparison.tenKm.count, 0)
  assert.equal((await parent('/symptoms/analyze', { text: 'fever', lng: 77, lat: 11 }, 'POST')).code, 404)
  assert.equal((await root(enable, { revision: 3 })).code, 200)
  await checkDiscovery(1)
  assert.equal((await parent('/user/saved')).data[0].phone, '5550101')
  const confirm = { revision: 4, reason: 'Verified duplicate', confirmName: h.name }
  assert.equal((await root(remove, { ...confirm, confirmName: 'Other' }, 'DELETE')).code, 400)
  assert.equal((await root(remove, { ...confirm, reason: '' }, 'DELETE')).code, 400)
  const failure = t.mock.method(ManagementEvent, 'create', async () => { throw new Error('test rollback') })
  assert.equal((await root(remove, confirm, 'DELETE')).code, 503)
  failure.mock.restore()
  assert.equal((await parent('/user/saved')).data.length, 1)
  assert.equal(await Rating.countDocuments({ hospital: id }), 1)
  assert.equal(String((await User.findById(owner.id)).managedHospital), id)
  assert.equal((await root(remove, confirm, 'DELETE')).code, 200)
  assert.equal(await Hospital.countDocuments(), 21)
  assert.equal(await Rating.countDocuments({ hospital: id }), 0)
  assert.equal(await User.countDocuments({ savedHospitals: id }), 0)
  assert.equal((await User.findById(owner.id)).managedHospital, null)
  assert.deepEqual((await root('/admin/activity')).data.events.map(e => e.action), ['deleted', 'enabled', 'disabled'])
  const added = await root('/hospitals/submit', {
    name: 'New clinic', district: 'Chennai', address: 'QA', coordinates: [80, 13], phone: '5550100',
  }, 'POST')
  assert.equal(added.code, 201)
  assert.equal(added.data.hospital.status, 'pending')
  assert.equal((await User.findById(root.id)).managedHospital, null)
  assert.equal((await root('/admin/all?district=chennai')).data.count, 1)
  const inbox = (await owner('/notifications')).data
  assert.equal(inbox.unread, 4)
  assert.ok(inbox.notifications.some(n => n.message.includes(reason)))
  assert.ok(inbox.notifications.some(n => n.title === 'Hospital update approved'))
  assert.equal((await root('/notifications')).data.unread, 1)
  assert.equal((await parent('/notifications')).code, 403)
  const idToRead = inbox.notifications[0]._id
  assert.equal((await root('/notifications/' + idToRead + '/read', {})).code, 404)
  assert.equal((await owner('/notifications/' + idToRead + '/read', {})).code, 200)
  assert.equal((await owner('/notifications')).data.unread, 3)
  assert.equal((await owner('/notifications/read-all', {})).code, 200)
  assert.equal((await owner('/notifications')).data.unread, 0)
  assert.equal((await owner('/notifications')).data.count, 4)
})
