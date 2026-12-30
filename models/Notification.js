import mongoose from 'mongoose'

const schema = new mongoose.Schema({
  recipient: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
  hospital: mongoose.Schema.Types.ObjectId,
  title: { type: String, required: true },
  message: { type: String, required: true },
  readAt: { type: Date, default: null },
}, { timestamps: true })
schema.index({ recipient: 1, createdAt: -1, _id: -1 })
schema.index({ recipient: 1, readAt: 1 })
export default mongoose.model('Notification', schema)
