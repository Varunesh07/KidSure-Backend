import { changesFor, conflict, privateFields, transition } from '../utils/reviews.js'
import mongoose from 'mongoose'
import { notifyReviewers } from '../utils/notifications.js'
import { validCoordinates, validPhone, normalized } from '../utils/quality.js'
import express from 'express'
import Hospital, { published } from '../models/Hospital.js'
import {
  protect,
  hospitalAdminOnly,
  superAdminOnly,
} from '../middleware/authMiddleware.js'
import upload from '../middleware/upload.js'
import User from '../models/User.js'


const router = express.Router()

// GET /api/hospitals/nearby
// called on home page load — fetches hospitals near the user's location
// Automatically expands search from initial radius (e.g. 10km) to 50km if 0 hospitals found
router.get('/nearby', protect, async (req, res) => {
  try {
    const { lng, lat, radius = 10000, extended } = req.query

    if (!lng || !lat) {
      return res.status(400).json({ message: 'lng and lat are required' })
    }

    const parsedLng = parseFloat(lng)
    const parsedLat = parseFloat(lat)
    const initialDist = parseFloat(radius)

    const findHospitals = async (maxDist) => {
      return await Hospital.find({
        ...published(),
        location: {
          $near: {
            $geometry: {
              type: 'Point',
              coordinates: [parsedLng, parsedLat],
            },
            $maxDistance: maxDist,
          },
        },
      }).limit(20)
    }

    let hospitals = await findHospitals(initialDist)
    let autoExpanded = false
    let radiusUsedKm = Math.round(initialDist / 1000)

    // Fallback: If 0 hospitals found within initial radius, auto-expand to 50km
    if (hospitals.length === 0 && initialDist < 50000) {
      hospitals = await findHospitals(50000)
      if (hospitals.length > 0) {
        autoExpanded = true
        radiusUsedKm = 50
      }
    }

    res.set('x-auto-expanded', autoExpanded ? 'true' : 'false')
    res.set('x-radius-used-km', radiusUsedKm.toString())

    if (extended === 'true') {
      return res.status(200).json({
        hospitals,
        autoExpanded,
        radiusUsedKm,
        count: hospitals.length,
      })
    }

    return res.status(200).json(hospitals)
  } catch (err) {
    console.error(err)
    return res
      .status(500)
      .json({ message: 'Server error fetching nearby hospitals' })
  }
})

// GET /api/hospitals/search
// search page — filter by category and distance
router.get('/search', protect, async (req, res) => {
  try {
    const { lng, lat, radius = 5000, category } = req.query

    if (!lng || !lat) {
      return res.status(400).json({ message: 'lng and lat are required' })
    }

    // build the query object dynamically
    const query = {
      ...published(),
      location: {
        $near: {
          $geometry: {
            type: 'Point',
            coordinates: [parseFloat(lng), parseFloat(lat)],
          },
          $maxDistance: parseFloat(radius),
        },
      },
    }

    // only add category filter if one was passed
    if (category) {
      query.categories = { $in: [category] }
    }

    const hospitals = await Hospital.find(query).limit(20)

    return res.status(200).json(hospitals)
  } catch (err) {
    console.error(err)
    return res.status(500).json({ message: 'Server error searching hospitals' })
  }
})

router.post('/check-duplicates', protect, hospitalAdminOnly, async (req, res) => {
  const { name, address, coordinates } = req.body
  if (typeof name !== 'string' || typeof address !== 'string' || !validCoordinates(coordinates)) {
    return res.status(400).json({ message: 'Enter hospital details and select a location.' })
  }
  const filter = { submittedBy: { $exists: true } }
  if (mongoose.isObjectIdOrHexString(req.body.excludeId)) filter._id = { $ne: req.body.excludeId }
  const [sameAddress, nearby] = await Promise.all([
    Hospital.countDocuments({ ...filter, $expr: { $and: [
      { $eq: [normalized('$name'), name.trim().toLowerCase()] },
      { $eq: [normalized('$address'), address.trim().toLowerCase()] },
    ] } }),
    Hospital.find({ ...filter, $expr: { $eq: [normalized('$name'), name.trim().toLowerCase()] },
      location: { $near: { $geometry: { type: 'Point', coordinates }, $maxDistance: 500 } } })
      .select('_id').limit(20),
  ])
  res.json({ sameAddress, nearby: nearby.length })
})

// GET /api/hospitals/:id
// hospital detail page
router.get('/:id', protect, async (req, res) => {
  try {
    const canManage = req.user.role === 'hospital_admin' || req.user.role === 'superadmin'
    if (req.query.review === '1') {
      if (!canManage) return res.status(404).json({ message: 'Hospital not found' })
      const listing = await Hospital.findOne({ _id: req.params.id, submittedBy: req.user._id }).select(privateFields)
      if (!listing) return res.status(404).json({ message: 'Hospital not found' })
      return res.json(listing)
    }
    const hospital = await Hospital.findById(req.params.id).populate('submittedBy', 'name email')

    if (!hospital) {
      return res.status(404).json({ message: 'Hospital not found' })
    }

    // Only allow viewing unapproved hospitals if the user is the owner or a superadmin
    if (hospital.status !== 'approved' || hospital.isActive === false) {
      const isOwner = canManage && hospital.submittedBy?._id.toString() === req.user._id.toString();
      const isSuperAdmin = req.user.role === 'superadmin';
      
      if (!isOwner && !isSuperAdmin) {
        return res.status(404).json({ message: 'Hospital not found' });
      }
    }

    return res.status(200).json(hospital)
  } catch (err) {
    console.error(err)
    return res.status(500).json({ message: 'Server error fetching hospital' })
  }
})

// POST /api/hospitals/submit
// hospital_admin submits a new hospital listing
router.post('/submit', protect, hospitalAdminOnly, async (req, res) => {
  try {
    const {
      name,
      address,
      phone,
      coverImage,
      coordinates, // [lng, lat] from the map picker in the form
      categories,
      operatingHours,
      is24x7,
      isEmergency,
    } = req.body

    if (!name || !address || !req.body.district?.trim() || !validCoordinates(coordinates) || (phone && !validPhone(phone))) {
      return res
        .status(400)
        .json({ message: 'Provide a name, address, district, valid location and a valid phone number if available.' })
    }

    // check if this hospital_admin already submitted a hospital
    const individual = req.user.role === 'hospital_admin'
    if (individual && await Hospital.exists({ submittedBy: req.user._id })) {
      return res
        .status(400)
        .json({ message: 'You have already submitted a hospital listing' })
    }

    const hospital = await mongoose.connection.transaction(async session => {
      const [listing] = await Hospital.create([{
        name,
        address,
        district: req.body.district,
        phone: phone?.trim() || null,
        coverImage: coverImage || '',
        location: {
          type: 'Point',
          coordinates: coordinates, // [lng, lat]
        },
        categories: categories || [],
        operatingHours: operatingHours || [],
        is24x7: is24x7 || false,
        isEmergency: isEmergency || false,
        status: 'pending', // always starts as pending
        submittedBy: req.user._id,
        history: [{ actor: req.user._id, at: new Date(), action: 'submitted', revision: 0 }],
      }], { session })

      // Catalog submissions by superadmins must not claim the one-clinic profile.
      if (individual) {
        await User.findByIdAndUpdate(req.user._id, { managedHospital: listing._id }, { session })
      }
      await notifyReviewers(listing, session)
      return listing
    })

    return res.status(201).json({
      message: 'Hospital submitted successfully, awaiting approval',
      hospital,
    })
  } catch (err) {
    console.error(err)
    return res.status(500).json({ message: 'Server error submitting hospital' })
  }
})

// PUT /api/hospitals/:id/edit
// hospital_admin edits their own listing
router.put('/:id/edit', protect, hospitalAdminOnly, async (req, res) => {
  try {
    const hospital = await Hospital.findById(req.params.id).select(privateFields)

    if (!hospital) {
      return res.status(404).json({ message: 'Hospital not found' })
    }

    // make sure this admin owns this hospital
    if (req.user.role !== 'superadmin' && hospital.submittedBy.toString() !== req.user._id.toString()) {
      return res
        .status(403)
        .json({ message: 'You can only edit your own hospital listing' })
    }

    if (req.body?.revision !== (hospital.revision ?? 0)) {
      return res.status(409).json({ message: conflict })
    }
    const live = hospital.status === 'approved'
    if (live && hospital.review?.state === 'pending') {
      return res.status(409).json({ message: 'An update is already awaiting review.' })
    }
    let changes
    try {
      changes = changesFor(hospital, req.body)
    } catch (error) {
      return res.status(400).json({ message: error.message })
    }
    const fields = Object.keys(changes)
    if (!fields.length) return res.status(400).json({ message: 'No changes to submit.' })
    const priority = changes.isEmergency === false || changes.is24x7 === false ||
      fields.includes('operatingHours')
    const set = live
      ? { review: { state: 'pending', changes, submittedAt: new Date(), priority } }
      : { ...changes, status: 'pending', approvedAt: null }
    const updated = await transition(hospital, req.user._id, 'submitted', fields, set)
    if (!updated) return res.status(409).json({ message: conflict })
    return res.json({ message: 'Submitted for review', hospital: updated })
  } catch (err) {
    console.error(err)
    return res.status(500).json({ message: 'Server error updating hospital' })
  }
})

router.post(
  '/upload-image',
  protect,
  hospitalAdminOnly,
  upload.single('coverImage'),
  async (req, res) => {
    try {
      if (!req.file) {
        return res.status(400).json({ message: 'No image file provided' })
      }

      // Cloudinary URL is automatically attached to req.file by multer-storage-cloudinary
      return res.status(200).json({ url: req.file.path })
    } catch (err) {
      console.error(err)
      return res.status(500).json({ message: 'Image upload failed' })
    }
  },
)

export default router
