import { isDeepStrictEqual } from 'node:util'
import Hospital from '../models/Hospital.js'
import mongoose from 'mongoose'
import { notifyOwner, notifyReviewers } from './notifications.js'
import { validPhone } from './quality.js'

export const privateFields = '+revision +review +history +rejectionReason +disabledReason +disabledAt'
export const conflict = 'This submission changed. Refresh and review the latest version.'
const editable = ['name', 'address', 'district', 'phone', 'coverImage', 'categories',
  'operatingHours', 'is24x7', 'isEmergency', 'location']

export function changesFor(hospital, body) {
  if (body.phone && body.phone !== hospital.phone && !validPhone(body.phone)) throw new Error('Enter a valid phone number or leave it blank.')
  if (Object.hasOwn(body, 'district') && body.district !== hospital.district && !body.district?.trim()) throw new Error('Enter a district.')
  const before = hospital.toObject()
  const candidate = new Hospital(before)
  for (const field of editable) {
    if (field !== 'location' && Object.hasOwn(body, field)) candidate.set(field, body[field])
  }
  if (Object.hasOwn(body, 'phone') && !body.phone) candidate.phone = null
  const { coordinates } = body
  if (coordinates !== undefined) {
    if (!Array.isArray(coordinates) || coordinates.length !== 2 ||
        !coordinates.every(Number.isFinite) ||
        Math.abs(coordinates[0]) > 180 || Math.abs(coordinates[1]) > 90) {
      throw new Error('Invalid hospital coordinates')
    }
    candidate.location = { type: 'Point', coordinates }
  }
  const invalid = candidate.validateSync()
  if (invalid) throw new Error('Check the hospital details and try again.')
  const after = candidate.toObject()
  // Ignore regenerated subdocument IDs when comparing schedules.
  for (const doc of [before, after]) {
    for (const hour of doc.operatingHours || []) delete hour._id
  }
  return Object.fromEntries(editable
    .filter(key => !isDeepStrictEqual(before[key], after[key]))
    .map(key => [key, after[key]]))
}

// One conditional write publishes the changes and records the decision together.
// Documents created before versioning start at revision zero.
export function transition(hospital, actor, action, fields, set, reason = '') {
  const revision = hospital.revision ?? 0
  const filter = {
    _id: hospital._id, submittedBy: hospital.submittedBy, status: hospital.status,
    revision: revision || { $in: [null, 0] },
  }
  const entry = { actor, action, fields, reason, revision: revision + 1, at: new Date() }
  return mongoose.connection.transaction(async session => {
    const updated = await Hospital.findOneAndUpdate(filter, {
      $set: { ...set, rejectionReason: reason },
      $inc: { revision: 1 },
      $push: { history: { $each: [entry], $slice: -100 } },
    }, { returnDocument: 'after', runValidators: true, session }).select(privateFields)
    if (updated) {
      if (action === 'submitted') await notifyReviewers(updated, session)
      else await notifyOwner(updated, actor, hospital.status === 'approved' ? 'update ' + action : action, reason, session)
    }
    return updated
  })
}

export async function decide(req, res) {
  const approve = req.route.path === '/approve/:id'
  const reason = !approve && typeof req.body?.reason === 'string' ? req.body.reason.trim() : ''
  if (!approve && (!reason || reason.length > 1000)) {
    return res.status(400).json({ message: 'Provide a rejection reason of 1 to 1000 characters.' })
  }
  const h = await Hospital.findById(req.params.id).select(privateFields)
  if (!h) return res.status(404).json({ message: 'Hospital not found' })
  const live = h.status === 'approved'
  if (req.body?.revision !== (h.revision ?? 0) ||
      (live ? h.review?.state !== 'pending' : h.status !== 'pending')) {
    return res.status(409).json({ message: conflict })
  }
  const changes = live ? h.review.changes : {}
  const set = approve
    ? { ...changes, status: 'approved', approvedAt: new Date(), review: null }
    : live ? { 'review.state': 'rejected' } : { status: 'rejected', approvedAt: null }
  const updated = await transition(h, req.user._id, approve ? 'approved' : 'rejected',
    Object.keys(changes), set, reason)
  if (!updated) return res.status(409).json({ message: conflict })
  return res.json({ hospital: updated })
}
