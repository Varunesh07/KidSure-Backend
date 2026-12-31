import test from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import express from 'express'
import User from '../models/User.js'
import Hospital from '../models/Hospital.js'
import auth from '../routes/auth.js'
import admin from '../routes/admin.js'

// Exercise login and the protected review queue without connecting to MongoDB.
test('review dashboard enforces database roles after password login', async t => {
  process.env.ACCESS_TOKEN_SECRET = randomUUID()
  process.env.REFRESH_TOKEN_SECRET = randomUUID()
  const account = {
    _id: 'fixture', role: 'user', refreshTokens: [],
    matchPassword: async value => value === 'fixture-password',
    save: async () => {},
  }
  t.mock.method(User, 'findOne', async () => account)
  t.mock.method(User, 'updateOne', async () => ({ matchedCount: 1 }))
  t.mock.method(User, 'findById', () => ({ select: async () => account }))
  const queue = []
  t.mock.method(Hospital, 'find', () => ({
    select() { return this },
    populate: () => ({ sort: async () => queue }),
  }))
  t.mock.method(Hospital, 'countDocuments', async ({ status }) => status === 'approved' ? 3 : 1)
  const app = express()
  app.use(express.json())
  app.use('/api/auth', auth)
  app.use('/api/admin', admin)
  const server = app.listen(0, '127.0.0.1')
  t.after(() => server.close())
  await once(server, 'listening')
  const base = 'http://127.0.0.1:' + server.address().port
  const url = base + '/api/admin/pending'
  assert.equal((await fetch(url)).status, 401)
  for (const role of ['user', 'hospital_admin', 'superadmin']) {
    account.role = role
    const result = await fetch(base + '/api/auth/login', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'fixture@example.invalid', password: 'fixture-password' }),
    })
    assert.equal(result.status, 200)
    const session = await result.json()
    assert.equal(session.role, role)
    const request = () => fetch(url, { headers: { Authorization: 'Bearer ' + session.accessToken } })
    const response = await request()
    if (role !== 'superadmin') {
      assert.equal(response.status, 403)
      continue
    }
    assert.equal(response.status, 200)
    assert.deepEqual(await response.json(), {
      count: 0, summary: { approved: 3, rejected: 1 }, hospitals: [],
    })
    queue.push({ name: 'Test clinic' })
    assert.equal((await (await request()).json()).count, 1)
    account.role = 'user'
    assert.equal((await request()).status, 403)
  }
})
