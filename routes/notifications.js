import express from 'express'
import mongoose from 'mongoose'
import Notification from '../models/Notification.js'
import { protect, hospitalAdminOnly } from '../middleware/authMiddleware.js'

const router = express.Router()
router.use(protect, hospitalAdminOnly)

router.get('/', async (req, res) => {
  const filter = { recipient: req.user._id }
  const page = Math.max(1, Math.min(100000, parseInt(req.query.page, 10) || 1))
  const [notifications, count, unread] = await Promise.all([
    Notification.find(filter).sort({ createdAt: -1, _id: -1 }).skip((page - 1) * 20).limit(20),
    Notification.countDocuments(filter),
    Notification.countDocuments({ ...filter, readAt: null }),
  ])
  res.json({ notifications, count, unread, page, limit: 20 })
})

router.put('/read-all', async (req, res) => {
  await Notification.updateMany({ recipient: req.user._id, readAt: null }, { $set: { readAt: new Date() } })
  res.json({ message: 'Notifications marked as read' })
})

router.put('/:id/read', async (req, res) => {
  if (!mongoose.isObjectIdOrHexString(req.params.id)) return res.status(400).json({ message: 'Invalid notification' })
  const notification = await Notification.findOneAndUpdate(
    { _id: req.params.id, recipient: req.user._id },
    { $set: { readAt: new Date() } }, { returnDocument: 'after' },
  )
  if (!notification) return res.status(404).json({ message: 'Notification not found' })
  res.json(notification)
})
export default router
