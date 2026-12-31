import test from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import express from 'express'
import cookieParser from 'cookie-parser'
import mongoose from 'mongoose'
import jwt from 'jsonwebtoken'
import User from '../models/User.js'
import auth from '../routes/auth.js'
import { hashToken } from '../utils/tokens.js'

test('real refresh lifecycle and controlled database races', async t => {
  process.env.ACCESS_TOKEN_SECRET = randomUUID()
  process.env.REFRESH_TOKEN_SECRET = randomUUID()
  process.env.ACCESS_TOKEN_EXPIRY = '15m'
  process.env.REFRESH_TOKEN_EXPIRY = '7d'
  process.env.NODE_ENV = 'development'
  const dbName = 'kidsure_refresh_test_' + randomUUID().replaceAll('-', '')
  await mongoose.connect('mongodb://127.0.0.1:' + (Number(process.env.TEST_MONGO_PORT) || 27017), { dbName, serverSelectionTimeoutMS: 5000 })
  t.after(async () => {
    try {
      if (mongoose.connection.name === dbName) await mongoose.connection.dropDatabase()
    } finally { await mongoose.disconnect() }
  })
  const app = express()
  app.use(express.json(), cookieParser())
  app.use('/auth', auth)
  const server = app.listen(0, '127.0.0.1')
  t.after(() => server.close())
  await once(server, 'listening')
  const base = 'http://127.0.0.1:' + server.address().port + '/auth/'
  const password = randomUUID()
  async function call(path, { token, access, body, method = 'POST' } = {}) {
    const response = await fetch(base + path, {
      method,
      headers: {
        ...(token && { Cookie: 'refreshToken=' + token }),
        ...(access && { Authorization: 'Bearer ' + access }),
        'Content-Type': 'application/json',
      },
      body: body && JSON.stringify(body),
    })
    const cookie = response.headers.get('set-cookie')
    return { status: response.status, body: await response.json(), cookie,
      token: cookie?.match(/^refreshToken=([^;]+)/)?.[1] }
  }
  async function fixture() {
    const email = randomUUID() + '@example.invalid'
    const user = await User.create({ name: 'Test', email, password })
    const login = () => call('login', { body: { email, password } })
    const [a, b] = await Promise.all([login(), login()])
    assert.equal(a.status, 200)
    assert.equal(b.status, 200)
    assert.notEqual(jwt.decode(a.token).familyId, jwt.decode(b.token).familyId)
    assert.equal((await User.findById(user._id)).refreshTokens.length, 2)
    return { user, a, b, login }
  }
  const familyCount = async (user, token) => (await User.findById(user._id)).refreshTokens
    .filter(r => r.familyId === jwt.decode(token).familyId).length
  const rotate = token => call('refresh', { token })
  const logout = token => call('logout', { token })
  const originalUpdate = User.updateOne
  const isRotation = filter => !!filter.refreshTokens?.$elemMatch
  function defer() {
    let resolve
    const promise = new Promise(r => { resolve = r })
    return { promise, resolve }
  }

  await t.test('login, rotation, strict reuse, logout and profile-only me', async () => {
    const { user, a, b } = await fixture()
    assert.match(a.cookie, /HttpOnly/i)
    assert.match(a.cookie, /SameSite=Lax/i)
    const next = await rotate(a.token)
    assert.equal(next.status, 200)
    assert.notEqual(next.token, a.token)
    assert.equal(jwt.decode(next.token).familyId, jwt.decode(a.token).familyId)
    const records = (await User.findById(user._id)).refreshTokens
    assert.ok(records.some(r => r.tokenHash === hashToken(next.token)))
    assert.ok(!records.some(r => r.tokenHash === hashToken(a.token)))
    assert.equal((await rotate(a.token)).status, 401)
    assert.equal(await familyCount(user, a.token), 0)
    assert.equal(await familyCount(user, b.token), 1)
    const me = await call('me', { method: 'GET', access: next.body.accessToken })
    assert.equal(me.status, 200)
    assert.equal(me.body._id, String(user._id))
    assert.ok(!('accessToken' in me.body) && !('token' in me.body))
    const ended = await logout(b.token)
    assert.equal(ended.status, 200)
    assert.match(ended.cookie, /Expires=/i)
    assert.ok(!/Max-Age=/i.test(ended.cookie))
    assert.equal(await familyCount(user, b.token), 0)
  })

  await t.test('same-token synchronized requests consume once and revoke family', async () => {
    const { user, a, b } = await fixture()
    const barrier = defer()
    let arrived = 0
    User.updateOne = async function(filter, ...args) {
      if (isRotation(filter)) {
        if (++arrived === 2) barrier.resolve()
        await barrier.promise
      }
      return originalUpdate.call(this, filter, ...args)
    }
    try {
      const responses = await Promise.all([rotate(a.token), rotate(a.token)])
      assert.deepEqual(responses.map(r => r.status).sort(), [200, 401])
      assert.equal(await familyCount(user, a.token), 0)
      assert.equal(await familyCount(user, b.token), 1)
    } finally { User.updateOne = originalUpdate }
  })

  await t.test('distinct family rotations and concurrent login preserve every session', async () => {
    const { user, a, b, login } = await fixture()
    const [first, second, third] = await Promise.all([rotate(a.token), rotate(b.token), login()])
    for (const result of [first, second, third]) assert.equal(result.status, 200)
    const stored = (await User.findById(user._id)).refreshTokens
    assert.equal(stored.length, 3)
    for (const result of [first, second, third]) assert.ok(stored.some(r => r.tokenHash === hashToken(result.token)))
    assert.equal((await logout(a.token)).status, 200)
    assert.equal(await familyCount(user, a.token), 0)
    assert.equal(await familyCount(user, b.token), 1)
    assert.equal(await familyCount(user, third.token), 1)
  })

  for (const afterWrite of [false, true]) {
    await t.test('logout while refresh paused ' + (afterWrite ? 'after write' : 'before write'), async () => {
      const { user, a, b } = await fixture()
      const observed = defer(), release = defer()
      User.updateOne = async function(filter, ...args) {
        if (!isRotation(filter)) return originalUpdate.call(this, filter, ...args)
        if (afterWrite) {
          const result = await originalUpdate.call(this, filter, ...args)
          observed.resolve()
          await release.promise
          return result
        }
        observed.resolve()
        await release.promise
        return originalUpdate.call(this, filter, ...args)
      }
      try {
        const pending = rotate(a.token)
        await observed.promise
        assert.equal((await logout(a.token)).status, 200)
        release.resolve()
        const result = await pending
        assert.equal(result.status, afterWrite ? 200 : 401)
        assert.equal(await familyCount(user, a.token), 0)
        assert.equal(await familyCount(user, b.token), 1)
        if (afterWrite) assert.equal((await rotate(result.token)).status, 401)
      } finally { release.resolve(); User.updateOne = originalUpdate }
    })
  }

  await t.test('write failures do not issue credentials or report successful revocation', async () => {
    const { user, a } = await fixture()
    User.updateOne = async () => { throw new Error('fixture write failure') }
    try {
      const rotation = await rotate(a.token)
      assert.equal(rotation.status, 500)
      assert.equal(rotation.cookie, null)
      assert.equal((await logout(a.token)).status, 503)
      assert.equal(await familyCount(user, a.token), 1)
    } finally { User.updateOne = originalUpdate }
  })

  await t.test('expired, tampered and legacy refresh credentials cannot rotate', async () => {
    const { user, a, b } = await fixture()
    assert.equal((await rotate(a.token + 'invalid')).status, 401)
    assert.equal((await logout(a.token + 'invalid')).status, 401)
    const expired = jwt.sign({ id: user.id, familyId: jwt.decode(a.token).familyId }, process.env.REFRESH_TOKEN_SECRET, { expiresIn: '0s' })
    assert.equal((await rotate(expired)).status, 401)
    await User.updateOne({ _id: user._id, 'refreshTokens.tokenHash': hashToken(a.token) },
      { $set: { 'refreshTokens.$.expiresAt': new Date(0) } })
    assert.equal((await rotate(a.token)).status, 401)
    const legacy = jwt.sign({ id: user.id }, process.env.REFRESH_TOKEN_SECRET, { expiresIn: '7d' })
    await User.updateOne({ _id: user._id }, { $push: { refreshTokens: { tokenHash: hashToken(legacy), expiresAt: new Date(Date.now() + 60000) } } })
    assert.equal((await rotate(legacy)).status, 401)
    assert.equal(await familyCount(user, b.token), 1)
  })
})
