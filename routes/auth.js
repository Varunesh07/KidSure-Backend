import express from 'express'
import jwt from 'jsonwebtoken'
import { OAuth2Client } from 'google-auth-library'
import User from '../models/User.js'
import { protect } from '../middleware/authMiddleware.js'
import {
  generateTokens,
  getRefreshTokenCookieOptions,
  getRefreshTokenClearOptions,
  hashToken,
} from '../utils/tokens.js'

import { attachRefreshTokenToUser, rotateRefreshToken, revokeRefreshFamily } from '../utils/refreshSessions.js'

const googleClient = new OAuth2Client(process.env.GOOGLE_CLIENT_ID)
const router = express.Router()

// POST /api/auth/register
router.post('/register', async (req, res) => {
  try {
    const { name, email, password, phone, role } = req.body

    // basic validation
    if (!name || !email || !password) {
      return res
        .status(400)
        .json({ message: 'Name, email and password are required' })
    }

    // check if email already exists
    const existingUser = await User.findOne({ email })
    if (existingUser) {
      return res
        .status(400)
        .json({ message: 'An account with this email already exists' })
    }

    // only allow user or hospital_admin on register
    // superadmin can never be created via the API — set manually in Atlas
    const allowedRoles = ['user', 'hospital_admin']
    const assignedRole = allowedRoles.includes(role) ? role : 'user'

    const user = await User.create({
      name,
      email,
      password, // pre('save') hook in User.js hashes this automatically
      phone: phone || '',
      role: assignedRole,
    })

    // Generate token pair (short-lived access + long-lived refresh)
    const tokens = generateTokens(user)
    await attachRefreshTokenToUser(user, tokens)

    // Set HttpOnly refresh cookie
    res.cookie(
      'refreshToken',
      tokens.refreshToken,
      getRefreshTokenCookieOptions()
    )

    return res.status(201).json({
      _id: user._id,
      name: user.name,
      email: user.email,
      role: user.role,
      accessToken: tokens.accessToken,
      token: tokens.accessToken, // backward compatibility
    })
  } catch (err) {
    console.error('Registration error:', err)
    return res.status(500).json({ message: 'Server error during registration' })
  }
})

// POST /api/auth/login
router.post('/login', async (req, res) => {
  try {
    const { email, password } = req.body

    if (!email || !password) {
      return res
        .status(400)
        .json({ message: 'Email and password are required' })
    }

    // find user by email
    const user = await User.findOne({ email })
    if (!user) {
      return res.status(401).json({ message: 'Invalid email or password' })
    }

    const isMatch = await user.matchPassword(password)
    if (!isMatch) {
      return res.status(401).json({ message: 'Invalid email or password' })
    }

    // Generate token pair
    const tokens = generateTokens(user)
    await attachRefreshTokenToUser(user, tokens)

    // Set HttpOnly refresh cookie
    res.cookie(
      'refreshToken',
      tokens.refreshToken,
      getRefreshTokenCookieOptions()
    )

    const freshUser = await User.findById(user._id).select('-password')

    return res.status(200).json({
      _id: freshUser._id,
      name: freshUser.name,
      email: freshUser.email,
      role: freshUser.role,
      managedHospital: freshUser.managedHospital,
      savedHospitals: freshUser.savedHospitals || [],
      accessToken: tokens.accessToken,
      token: tokens.accessToken, // backward compatibility
    })
  } catch (err) {
    console.error('Login error:', err)
    return res.status(500).json({ message: 'Server error during login' })
  }
})

// POST /api/auth/refresh
// Receives HttpOnly cookie, verifies JWT signature, validates tokenHash in DB,
// prunes old token and rotates to issue a new access token and a new refresh token.
router.post('/refresh', async (req, res) => {
  try {
    const incoming = req.cookies?.refreshToken
    if (!incoming) return res.status(401).json({ message: 'Refresh token cookie missing' })

    let decoded
    try {
      decoded = jwt.verify(incoming, process.env.REFRESH_TOKEN_SECRET)
    } catch {
      res.clearCookie('refreshToken', getRefreshTokenClearOptions())
      return res.status(401).json({ message: 'Invalid or expired refresh token' })
    }

    const user = await User.findById(decoded.id)
    if (!user) {
      res.clearCookie('refreshToken', getRefreshTokenClearOptions())
      return res.status(401).json({ message: 'User not found' })
    }

    const incomingHash = hashToken(incoming)
    // Legacy refresh credentials cannot safely identify a rotation family.
    if (!decoded.familyId) {
      await revokeRefreshFamily(user._id, null, incomingHash)
      res.clearCookie('refreshToken', getRefreshTokenClearOptions())
      return res.status(401).json({ message: 'Legacy session. Please log in again.' })
    }

    const tokens = generateTokens(user, decoded.familyId)
    const result = await rotateRefreshToken(user._id, incomingHash, decoded.familyId, tokens)
    if (!result.matchedCount) {
      const active = await User.exists({
        _id: user._id,
        refreshTokens: { $elemMatch: { tokenHash: incomingHash, familyId: decoded.familyId } },
      })
      if (active) {
        await User.updateOne({ _id: user._id }, {
          $pull: { refreshTokens: { tokenHash: incomingHash, expiresAt: { $lte: new Date() } } },
        })
      } else {
        // A valid signed but consumed credential triggers strict family revocation.
        await revokeRefreshFamily(user._id, decoded.familyId, incomingHash)
      }
      res.clearCookie('refreshToken', getRefreshTokenClearOptions())
      return res.status(401).json({ message: active ? 'Refresh token has expired' : 'Refresh token reuse detected. Please log in again.' })
    }

    res.cookie('refreshToken', tokens.refreshToken, getRefreshTokenCookieOptions())
    return res.json({ accessToken: tokens.accessToken, token: tokens.accessToken })
  } catch (err) {
    console.error('Refresh token error:', err)
    return res.status(500).json({ message: 'Server error processing token refresh' })
  }
})

// Revoke the entire verified family, including any successor already issued.
router.post('/logout', async (req, res) => {
  const incoming = req.cookies?.refreshToken
  res.clearCookie('refreshToken', getRefreshTokenClearOptions())
  if (!incoming) return res.json({ message: 'Logged out successfully' })

  let decoded
  try {
    decoded = jwt.verify(incoming, process.env.REFRESH_TOKEN_SECRET)
  } catch {
    return res.status(401).json({ message: 'Invalid or expired refresh token' })
  }

  try {
    await revokeRefreshFamily(decoded.id, decoded.familyId, hashToken(incoming))
    return res.json({ message: 'Logged out successfully' })
  } catch (err) {
    console.error('Logout revocation failed:', err)
    return res.status(503).json({ message: 'Unable to confirm session revocation' })
  }
})

// GET /api/auth/me
// Returns the logged-in user profile
router.get('/me', protect, async (req, res) => {
  try {
    const freshUser = await User.findById(req.user._id).select('-password')

    return res.status(200).json({
      _id: freshUser._id,
      name: freshUser.name,
      email: freshUser.email,
      role: freshUser.role,
      managedHospital: freshUser.managedHospital,
      savedHospitals: freshUser.savedHospitals || [],
    })
  } catch (err) {
    console.error('Auth/me error:', err)
    return res.status(500).json({ message: 'Server error fetching user profile' })
  }
})

// POST /api/auth/google
router.post('/google', async (req, res) => {
  try {
    const { access_token } = req.body

    if (!access_token) {
      return res.status(400).json({ message: 'Google access token is required' })
    }

    // Fetch the user's profile from Google using the access token
    const googleRes = await fetch(
      'https://www.googleapis.com/oauth2/v3/userinfo',
      {
        headers: { Authorization: `Bearer ${access_token}` },
      }
    )

    if (!googleRes.ok) {
      return res
        .status(401)
        .json({ message: 'Invalid Google token. Please try again.' })
    }

    const { email, name } = await googleRes.json()

    // Check if a user with this Google email already exists
    let user = await User.findOne({ email })

    if (!user) {
      user = await User.create({
        name,
        email,
        password: `google_oauth_${Date.now()}`,
        role: 'user',
        phone: '',
      })
    }

    // Generate token pair
    const tokens = generateTokens(user)
    await attachRefreshTokenToUser(user, tokens)

    // Set HttpOnly refresh cookie
    res.cookie(
      'refreshToken',
      tokens.refreshToken,
      getRefreshTokenCookieOptions()
    )

    const freshUser = await User.findById(user._id).select('-password')
    return res.status(200).json({
      _id: freshUser._id,
      name: freshUser.name,
      email: freshUser.email,
      role: freshUser.role,
      managedHospital: freshUser.managedHospital,
      savedHospitals: freshUser.savedHospitals || [],
      accessToken: tokens.accessToken,
      token: tokens.accessToken, // backward compatibility
    })
  } catch (err) {
    console.error('Google Auth Error:', err)
    return res
      .status(401)
      .json({ message: 'Google sign-in failed. Please try again.' })
  }
})

export default router
