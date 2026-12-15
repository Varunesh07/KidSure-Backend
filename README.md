# KidSure API

KidSure helps users find nearby hospitals and filter facilities by specialty. This repository contains the Node.js, Express 5 and Mongoose backend for the [React client](https://github.com/Varunesh07/kidsurefrontend). Use matching feature branches for local development.

## Local development

Use Node.js 22.19 or a compatible recent release, npm and an isolated local MongoDB database. From the backend repository root, use PowerShell to install dependencies and create a local configuration if one does not already exist.

~~~powershell
npm ci
if (!(Test-Path .env)) { Copy-Item .env.example .env }
~~~

Edit .env before starting. Set MONGO_URI to a local database. Generate independent random ACCESS_TOKEN_SECRET and REFRESH_TOKEN_SECRET values. Run this command twice locally and save each result privately.

~~~sh
node -e "console.log(require('node:crypto').randomBytes(32).toString('hex'))"
~~~

Run `npm run dev` for nodemon or `npm start` for Node. The server connects to MongoDB before listening. GET / returns a JSON status message on port 5000 by default. An empty database will have no search results.

|Configuration|Purpose|
|---|---|
|NODE_ENV, PORT|Runtime mode and listening port|
|ACCESS_TOKEN_EXPIRY, REFRESH_TOKEN_EXPIRY|Default lifetimes of 15 minutes and 7 days|
|JWT_SECRET|Legacy access signing fallback when ACCESS_TOKEN_SECRET is unset|
|GOOGLE_CLIENT_ID|OAuth client initialization. The Google route calls UserInfo with the browser's Google access token|
|CLOUDINARY_CLOUD_NAME, CLOUDINARY_API_KEY, CLOUDINARY_API_SECRET|Required for hospital cover uploads|
|GROQ_API_KEY|Optional external symptom classification. Leave empty for local keyword matching|

Keep credentials outside Git. Only use synthetic inputs during development. Configuring Groq can send symptom text to an external provider.

## API architecture

[index.js](index.js) mounts 7 Express routers under /api after CORS, cookie parsing and JSON parsing. The routers implement 34 REST operations including 29 protected by bearer authentication. Totals are 16 GET, 13 POST, 4 PUT and 1 DELETE. The root status route is separate. Paths below are relative to each prefix.

|Prefix and implementation|GET|POST|PUT|DELETE|
|---|---|---|---|---|
|[/api/auth](routes/auth.js)|me|register, login, google, refresh, logout|—|—|
|[/api/hospitals](routes/hospitals.js)|nearby, search, :id|submit, upload-image|:id/edit|—|
|[/api/spatial](routes/spatial.js)|boundaries, within-boundary, smart-nearby, boundary-count, distances, radius-comparison|crud-demo|—|—|
|[/api/symptoms](routes/symptoms.js)|/|match, analyze, seed|—|—|
|[/api/ratings](routes/ratings.js)|:hospitalId/mine|:hospitalId|—|—|
|[/api/user](routes/user.js)|saved|saved/:hospitalId|—|—|
|[/api/admin](routes/admin.js)|pending, all, users|—|approve/:id, reject/:id, users/:id/promote|delete/:id|

The five auth POST routes do not require a bearer header. Refresh requires its cookie. For protected operations send `Authorization: Bearer <access-token>`. For example, GET /api/hospitals/search accepts lng, lat, radius in meters and optional category.

## Identity and sessions

Password sign-in uses bcrypt. Google OAuth2 sign-in exchanges the browser's Google access token for a local JWT pair after a UserInfo lookup by the server. [Token utilities](utils/tokens.js) issue a short-lived access JWT and an HttpOnly refresh cookie. The [User model](models/User.js) stores SHA-256 refresh hashes, expiry and family metadata. Refresh rotates the token. Reuse of a valid token whose hash is missing triggers token-family invalidation. Logout removes the matching stored hash and clears the cookie. Issued access tokens can remain valid until expiry.

[Authorization middleware](middleware/authMiddleware.js) loads the current user and enforces 3 roles. Users can discover, save and rate hospitals. Hospital admins can submit listings, upload covers and edit their own listings. Superadmins can also moderate listings, manage roles and seed symptoms.

Production mode switches the cookie from SameSite=Lax to SameSite=None with Secure. The current credentialed CORS policy reflects origins. Review allowed origins, self-registration of hospital admins and the authenticated CRUD demo before exposing a deployment.

## MongoDB and recommendations

The [models](models) define 5 collections and 7 secondary indexes, including 2 geospatial indexes. These are schema declarations. Confirm actual indexes in your own database.

|Model|Declared indexes|
|---|---|
|Hospital|location 2dsphere, district ascending|
|Boundary|boundary 2dsphere, unique name|
|User|unique email|
|Symptom|unique name|
|Rating|unique compound user and hospital|

- GeoJSON Points use longitude then latitude. $near orders approved hospitals by proximity. Smart nearby uses $geoNear with a default 10 km radius and retries at 50 km if empty. District containment uses $geoWithin. Aggregations group district totals and compare overlapping 2, 5 and 10 km lists via $facet.
- Structured matching sums weighted symptom tags, retrieves up to 20 nearby hospitals matching either of the two highest-scoring specialties and returns up to 5 ranked by summed category weights.
- Free text uses Groq when configured and keyword fallback on failure or empty output. Up to 15 nearby results receive a uniform display score. These suggestions do not measure clinical confidence.

## Data and offline checks

[District data](data/all_district_boundaries.json) contains 38 boundary entries read by seedBoundaries.js. The development workspace also contains 1,000 hospital entries in `../tamil_nadu_1000_hospitals.json`. This separate file is outside the repository and is expected by importHospitals.js. Neither count establishes live coverage. Imports write data. The hospital seed and symptom seed clear existing records. Avoid running them on shared databases.

With local signing secrets configured, run `node test/refreshToken.test.js` for 8 offline scenarios covering token generation, cookies, expiry, simulated rotation, replay, logout, tampering and duration parsing. The npm test script is a placeholder. testSpatial.js connects to the configured database and is excluded from offline checks.
