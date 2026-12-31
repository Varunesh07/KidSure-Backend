import express from 'express'
import mongoose from 'mongoose'
import Hospital from '../models/Hospital.js'
import User from '../models/User.js'
import Rating from '../models/Rating.js'
import ManagementEvent from '../models/ManagementEvent.js'
import { notifyOwner } from '../utils/notifications.js'
import { normalized, qualityKeys, qualitySnapshot } from '../utils/quality.js'
import { protect, superAdminOnly } from '../middleware/authMiddleware.js'
import { conflict, privateFields } from '../utils/reviews.js'

const router = express.Router()
const guards = [protect, superAdminOnly]
const limit = 20
const pageOf = value => Math.min(100000, Math.max(1, parseInt(value, 10) || 1))
function literal(value) {
  if (typeof value !== 'string' || !value.trim()) return null
  return new RegExp(value.trim().slice(0, 120).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i')
}

// Identify repeated name/address pairs across the entire catalog before filtering.
const duplicates = [
  { $group: {
    _id: { name: normalized('$name'), address: normalized('$address') },
    entries: { $push: '$$ROOT' }, size: { $sum: 1 },
  } },
  { $match: { size: { $gt: 1 } } },
  { $unwind: '$entries' },
  { $replaceWith: { $mergeObjects: ['$entries', { matches: '$size' }] } },
]

router.get('/all', ...guards, async (req, res) => {
  const { q, district, status, active, specialty, emergency, owner } = req.query
  const page = pageOf(req.query.page)
  const match = {}
  if (qualityKeys.includes(req.query.quality)) {
    const { issues } = await qualitySnapshot()
    match._id = { $in: issues[req.query.quality] }
  }
  const term = literal(q)
  if (term) match.$or = [{ name: term }, { address: term }, { district: term }]
  const city = literal(district)
  if (city) match.$and = [{ $or: [{ district: city }, { address: city }] }]
  if (['approved', 'pending', 'rejected'].includes(status)) match.status = status
  if (active === 'yes') match.isActive = { $ne: false }
  if (active === 'no') match.isActive = false
  if (['yes', 'no'].includes(emergency)) match.isEmergency = emergency === 'yes'
  if (typeof specialty === 'string' && specialty) match.categories = specialty
  const admin = literal(owner)
  if (admin) match.submittedBy = { $in: await User.distinct('_id', { $or: [{ name: admin }, { email: admin }] }) }
  const [result] = await Hospital.aggregate([
    { $project: { name: 1, address: 1, district: 1, categories: 1, isEmergency: 1,
      submittedBy: 1, location: 1, status: 1, isActive: 1 } },
    ...(req.query.duplicates === 'yes' ? duplicates : []),
    { $match: match },
    { $facet: {
      total: [{ $count: 'n' }],
      hospitals: [{ $sort: { name: 1, address: 1, _id: 1 } }, { $skip: (page - 1) * limit }, { $limit: limit }],
    } },
  ])
  res.json({ hospitals: result.hospitals, count: result.total[0]?.n ?? 0, page, limit })
})

router.get('/quality', ...guards, async (req, res) => {
  const { total, issues } = await qualitySnapshot()
  const brokenManagers = await User.aggregate([
    { $match: { managedHospital: { $ne: null } } },
    { $lookup: { from: 'hospitals', localField: 'managedHospital', foreignField: '_id', as: 'listing' } },
    { $match: { $expr: { $not: [{ $in: ['$_id', '$listing.submittedBy'] }] } } },
    { $project: { name: 1, managedHospital: 1 } },
    { $sort: { _id: 1 } },
  ])
  res.json({ total, counts: Object.fromEntries(qualityKeys.map(key => [key, issues[key].length])), brokenManagers })
})

router.get('/quality/compare/:id', ...guards, async (req, res) => {
  if (!mongoose.isObjectIdOrHexString(req.params.id)) return res.sendStatus(400)
  const h = await Hospital.findById(req.params.id)
  if (!h) return res.sendStatus(404)
  const matches = await Hospital.aggregate([
    { $match: { $expr: { $and: [
      { $eq: [normalized('$name'), h.name.trim().toLowerCase()] },
      { $eq: [normalized('$address'), h.address.trim().toLowerCase()] },
    ] } } },
    { $project: { name: 1, address: 1, district: 1, location: 1, phone: 1, status: 1, isActive: 1 } },
    { $sort: { _id: 1 } },
    { $limit: 100 },
  ])
  res.json(matches)
})

router.get('/activity', ...guards, async (req, res) => {
  const page = pageOf(req.query.page)
  const [events, count] = await Promise.all([
    ManagementEvent.find().sort({ at: -1, _id: -1 }).skip((page - 1) * limit).limit(limit).populate('actor', 'name'),
    ManagementEvent.countDocuments(),
  ])
  res.json({ events, count, page, limit })
})

router.get('/hospitals/:id', ...guards, async (req, res) => {
  if (!mongoose.isObjectIdOrHexString(req.params.id)) return res.sendStatus(400)
  const listing = await Hospital.findById(req.params.id).select(privateFields)
    .populate('submittedBy', 'name email role managedHospital')
  if (!listing) return res.status(404).json({ message: 'Listing no longer exists.' })
  res.json(listing)
})

function manage(action) {
  return async (req, res) => {
    const { revision, reason, confirmName } = req.body || {}
    const note = typeof reason === 'string' ? reason.trim() : ''
    if (!mongoose.isObjectIdOrHexString(req.params.id) || !Number.isSafeInteger(revision) ||
        revision < 0 || note.length > 1000 || (action !== 'enabled' && !note)) {
      return res.status(400).json({ message: 'Check the listing version and reason (up to 1000 characters).' })
    }
    try {
      const result = await mongoose.connection.transaction(async session => {
        const h = await Hospital.findById(req.params.id).select('+revision').session(session)
        if (!h) return [404, 'Listing no longer exists.']
        if (revision !== h.revision) return [409, conflict]
        const actor = req.user._id
        if (action === 'deleted') {
          if (confirmName !== h.name) return [400, 'Enter the exact hospital name.']
          await Rating.deleteMany({ hospital: h._id }, { session })
          await User.updateMany({ savedHospitals: h._id }, { $pull: { savedHospitals: h._id } }, { session })
          await User.updateMany({ managedHospital: h._id }, { $set: { managedHospital: null } }, { session })
          await h.deleteOne({ session })
        } else {
          const enable = action === 'enabled'
          if (enable === (h.isActive !== false)) return [409, conflict]
          const entry = { action, actor, reason: note, at: new Date(), revision: revision + 1 }
          await Hospital.updateOne({ _id: h._id }, {
            $set: enable ? { isActive: true } : {
              isActive: false, disabledReason: note, disabledBy: actor, disabledAt: entry.at,
            },
            ...(enable && { $unset: { disabledReason: 1, disabledBy: 1, disabledAt: 1 } }),
            $inc: { revision: 1 },
            $push: { history: { $each: [entry], $slice: -100 } },
          }, { session })
        }
        await ManagementEvent.create([{ hospital: h._id, name: h.name, actor, action, reason: note }], { session })
        await notifyOwner(h, actor, action, note, session)
        return [200, 'Hospital ' + action + '.']
      })
      res.status(result[0]).json({ message: result[1] })
    } catch (error) {
      console.error('Hospital management transaction failed', error.code ?? error.name)
      res.status(503).json({ message: 'Unable to confirm the change. Refresh and check the listing before retrying.' })
    }
  }
}

router.put('/disable/:id', ...guards, manage('disabled'))
router.put('/enable/:id', ...guards, manage('enabled'))
router.delete('/delete/:id', ...guards, manage('deleted'))
export default router
