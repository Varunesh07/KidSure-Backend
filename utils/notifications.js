import Notification from '../models/Notification.js'
import User from '../models/User.js'

export async function notifyReviewers(hospital, session) {
  const reviewers = await User.find({ role: 'superadmin', _id: { $ne: hospital.submittedBy } })
    .select('_id').session(session)
  if (reviewers.length) await Notification.insertMany(reviewers.map(user => ({
    recipient: user._id, hospital: hospital._id,
    title: hospital.status === 'approved' ? 'Hospital update awaiting review' : 'Hospital listing awaiting review',
    message: hospital.name,
  })), { session })
}

export async function notifyOwner(hospital, actor, action, reason, session) {
  if (String(actor) === String(hospital.submittedBy)) return
  await Notification.create([{
    recipient: hospital.submittedBy, hospital: hospital._id,
    title: 'Hospital ' + action,
    message: hospital.name + (reason ? ' — ' + reason : ''),
  }], { session })
}
