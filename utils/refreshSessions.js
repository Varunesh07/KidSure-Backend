import mongoose from 'mongoose'
import User from '../models/User.js'

function entry(tokens, now) {
  return {
    _id: new mongoose.Types.ObjectId(),
    tokenHash: tokens.tokenHash,
    familyId: tokens.familyId,
    createdAt: now,
    expiresAt: tokens.expiresAt,
  }
}

// Pipeline updates operate on the current stored array, so independent families
// are preserved even when another request changes the same user concurrently.
function appendAndPrune(tokens, now, consumedHash = null) {
  return [{ $set: {
    refreshTokens: { $concatArrays: [
      { $filter: {
        input: { $ifNull: ['$refreshTokens', []] },
        as: 'rt',
        cond: { $and: [
          { $gt: ['$$rt.expiresAt', now] },
          { $ne: ['$$rt.tokenHash', consumedHash] },
        ] },
      } },
      [entry(tokens, now)],
    ] },
  } }]
}

export async function attachRefreshTokenToUser(user, tokens) {
  const result = await User.updateOne({ _id: user._id }, appendAndPrune(tokens, new Date()), { updatePipeline: true })
  if (!result.matchedCount) throw new Error('User no longer exists')
}

export async function rotateRefreshToken(userId, incomingHash, familyId, tokens) {
  const now = new Date()
  // The credential must still be active at the instant of the update.
  return User.updateOne({
    _id: userId,
    refreshTokens: { $elemMatch: { tokenHash: incomingHash, familyId: familyId ?? null, expiresAt: { $gt: now } } },
  }, appendAndPrune(tokens, now, incomingHash), { updatePipeline: true })
}

export function revokeRefreshFamily(userId, familyId, legacyHash) {
  // Legacy credentials have no family; revoke their exact hash only.
  return User.updateOne({ _id: userId }, {
    $pull: { refreshTokens: familyId ? { familyId } : { tokenHash: legacyHash } },
  })
}
