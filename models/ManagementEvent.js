import mongoose from 'mongoose'

// Separate from listing history so deletion retains the reason and actor.
const schema = new mongoose.Schema({
  actor: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
  hospital: { type: mongoose.Schema.Types.ObjectId, required: true },
  name: { type: String, required: true },
  action: { type: String, enum: ['disabled', 'enabled', 'deleted'], required: true },
  reason: { type: String, maxlength: 1000 },
  at: { type: Date, default: Date.now },
})
schema.index({ at: -1, _id: -1 })

export default mongoose.model('ManagementEvent', schema)
