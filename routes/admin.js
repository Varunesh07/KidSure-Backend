import management from './management.js'
import { decide, privateFields } from '../utils/reviews.js'
import express from 'express'
import Hospital, { published } from '../models/Hospital.js'
import User from '../models/User.js'
import { protect, superAdminOnly } from '../middleware/authMiddleware.js'

const router = express.Router()

// GET /api/admin/pending
// returns all hospitals waiting for approval
router.get('/pending', protect, superAdminOnly, async (req, res) => {
  try {
    const [hospitals, approved, rejected] = await Promise.all([
      Hospital.find({ $or: [{ status: 'pending' }, { status: 'approved', 'review.state': 'pending' }] })
        .select(privateFields)
        .populate('submittedBy', 'name email phone')
        .sort({ createdAt: 1 }),
      Hospital.countDocuments(published()),
      Hospital.countDocuments({ status: 'rejected' }),
    ])

    hospitals.sort((a, b) => Number(!!b.review?.priority) - Number(!!a.review?.priority) ||
      (a.review?.submittedAt ?? a.createdAt) - (b.review?.submittedAt ?? b.createdAt))
    return res.status(200).json({
      count: hospitals.length,
      summary: { approved, rejected },
      hospitals,
    })
  } catch (err) {
    console.error(err)
    return res
      .status(500)
      .json({ message: 'Server error fetching pending hospitals' })
  }
})

router.use(management)

router.put('/approve/:id', protect, superAdminOnly, decide)
router.put('/reject/:id', protect, superAdminOnly, decide)

// GET /api/admin/users
// superadmin views all users — useful for promoting to hospital_admin
router.get('/users', protect, superAdminOnly, async (req, res) => {
  try {
    const users = await User.find().select('-password').sort({ createdAt: -1 })

    return res.status(200).json({
      count: users.length,
      users,
    })
  } catch (err) {
    console.error(err)
    return res.status(500).json({ message: 'Server error fetching users' })
  }
})

// PUT /api/admin/users/:id/promote
// superadmin promotes a regular user to hospital_admin
router.put('/users/:id/promote', protect, superAdminOnly, async (req, res) => {
  try {
    const user = await User.findById(req.params.id).select('-password')

    if (!user) {
      return res.status(404).json({ message: 'User not found' })
    }

    if (user.role === 'superadmin') {
      return res.status(400).json({ message: 'Cannot change superadmin role' })
    }

    if (user.role === 'hospital_admin') {
      return res
        .status(400)
        .json({ message: 'User is already a hospital admin' })
    }

    user.role = 'hospital_admin'
    await user.save()

    return res.status(200).json({
      message: 'User promoted to hospital admin',
      user,
    })
  } catch (err) {
    console.error(err)
    return res.status(500).json({ message: 'Server error promoting user' })
  }
})

export default router
