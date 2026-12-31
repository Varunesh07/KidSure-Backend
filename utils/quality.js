import Hospital from '../models/Hospital.js'

export const normalized = field => ({ $toLower: { $trim: { input: { $ifNull: [field, ''] } } } })
export function validCoordinates(value) {
  return Array.isArray(value) && value.length === 2 && value.every(Number.isFinite) &&
    Math.abs(value[0]) <= 180 && Math.abs(value[1]) <= 90
}
export function validPhone(value) {
  if (typeof value !== 'string' || !/^\+?[\d ()-]+$/.test(value.trim())) return false
  const digits = value.replace(/\D/g, '')
  return digits.length >= 7 && digits.length <= 15 && !/^0+$/.test(digits) && digits !== '0440000000'
}
export const qualityKeys = ['duplicates', 'contact', 'district', 'coordinates', 'ownership']

export async function qualitySnapshot() {
  const rows = await Hospital.aggregate([
    { $project: { name: 1, address: 1, district: 1, phone: 1, location: 1, submittedBy: 1 } },
    { $lookup: { from: 'users', localField: 'submittedBy', foreignField: '_id', as: 'owner',
      pipeline: [{ $project: { role: 1, managedHospital: 1 } }] } },
  ])
  const groups = new Map()
  const issues = Object.fromEntries(qualityKeys.map(key => [key, []]))
  for (const row of rows) {
    const key = JSON.stringify([row.name, row.address].map(v => String(v ?? '').trim().toLowerCase()))
    if (!groups.has(key)) groups.set(key, [])
    groups.get(key).push(row)
    if (!validPhone(row.phone)) issues.contact.push(row._id)
    if (!row.district?.trim()) issues.district.push(row._id)
    if (row.location?.type !== 'Point' || !validCoordinates(row.location.coordinates)) issues.coordinates.push(row._id)
    const owner = row.owner[0]
    if (!owner || !['superadmin', 'hospital_admin'].includes(owner.role) ||
        (owner.role === 'hospital_admin' && String(owner.managedHospital) !== String(row._id))) issues.ownership.push(row._id)
  }
  for (const group of groups.values()) if (group.length > 1) issues.duplicates.push(...group.map(row => row._id))
  return { total: rows.length, issues }
}
