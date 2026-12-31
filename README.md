# KidSure Backend

Node.js, Express and MongoDB API for location-aware paediatric hospital discovery, specialty matching and hospital administration.

[Frontend repository](https://github.com/Varunesh07/kidsurefrontend)

## Project status

The main branch includes staged hospital approvals, superadmin hospital management and in-app notifications. Production contained 362 hospital records after 660 repeated name-and-address records were removed on 31 December 2026. This is a dated database count. The original catalog contains synthetic entries whose locations and services require verification.

Superadmins can inspect quality statistics, compare potential duplicates and submit contact or district corrections through the review workflow. The deduplicated existing catalog remains the production dataset.

| Implemented statistic | Count |
|---|---:|
| REST operations under /api | 44 |
| Protected operations | 39 |
| Mounted API routers | 8 |
| User roles | 3 |
| MongoDB models | 7 |
| Declared secondary indexes | 10 |
| Geospatial indexes | 2 |
| District boundary definitions | 38 |
| Symptom seed definitions | 27 |

Counts describe the current application code. The root health check is separate from the API count.

## Architecture

React UI -> Axios (bearer token and refresh cookie) -> Express routes and role guards -> Mongoose -> MongoDB.

- Authentication supports password login and Google OAuth2 UserInfo lookup. Passwords use bcrypt. Access JWTs default to 15 minutes, refresh JWTs to 7 days. Refresh hashes use SHA-256. Conditional single-document rotation consumes the matching active hash and appends its successor in one write. Strict replay detection revokes the relevant family.
- Hospital discovery uses GeoJSON points, 2dsphere indexes, proximity search, containment and geospatial aggregation. Nearby search can expand from 10 km to 50 km when no results are found.
- Structured symptom matching sums specialty weights. Optional Groq text classification uses a keyword fallback. Recommendations are informational and have not been clinically validated.
- Hospital administrators submit listings and edits. Approved details stay published while proposed changes await review. Revision checks reject stale decisions.
- Superadmins search and paginate listings, inspect source details and ownership, approve or reject requests, disable and enable listings, and permanently delete records with confirmation.
- Notifications are persisted for administrative submissions and decisions with read/unread state. Hospital actions and notification writes use MongoDB transactions.
- Ratings and saved hospitals are associated with authenticated users. Disabled and unapproved listings are excluded from discovery.

## Setup

Use Node.js 22.19 or a compatible recent release, npm, and a MongoDB replica set or sharded cluster. Transactions require this database topology.

    git clone https://github.com/Varunesh07/KidSure-Backend.git
    cd KidSure-Backend
    npm ci

Create an ignored local .env file. Use a separate development database.

~~~dotenv
MONGO_URI=mongodb://127.0.0.1:27017/kidsure_dev?replicaSet=rs0
PORT=5000
NODE_ENV=development
ACCESS_TOKEN_SECRET=
REFRESH_TOKEN_SECRET=
ACCESS_TOKEN_EXPIRY=15m
REFRESH_TOKEN_EXPIRY=7d
GOOGLE_CLIENT_ID=
GROQ_API_KEY=
CLOUDINARY_CLOUD_NAME=
CLOUDINARY_API_KEY=
CLOUDINARY_API_SECRET=
~~~

Generate independent random signing secrets and keep them private. JWT_SECRET is a legacy access-token fallback. Google and Cloudinary configuration is needed for their respective features. Leave GROQ_API_KEY empty to use keyword classification.

    npm run dev

GET / returns a JSON health response after MongoDB connects. In production use npm start. Production cookies use HttpOnly, Secure and SameSite=None. Development uses SameSite=Lax. The current CORS implementation reflects origins with credentials. Review allowed origins before public deployment.

## Data and seeding

- data/all_district_boundaries.json contains 38 boundary entries. node seedBoundaries.js imports boundary data into the configured database.
- importHospitals.js expects ../tamil_nadu_1000_hospitals.json, a separate synthetic development dataset. Do not use it as a verified healthcare directory or rerun it on the deduplicated production catalog.
- node seed.js clears hospital records before inserting sample data. Run only against a disposable database.
- POST /api/symptoms/seed replaces the symptom collection and requires superadmin authorization.

## API reference

Each path below is relative to /api and the listed prefix. All operations require bearer authentication except the five auth POST operations. Refresh requires its cookie. Role guards apply to administrative actions.

| Prefix | GET | POST | PUT | DELETE |
|---|---|---|---|---|
| auth | me | register, login, google, refresh, logout | | |
| hospitals | nearby, search, :id | submit, upload-image, check-duplicates | :id/edit | |
| spatial | boundaries, within-boundary, smart-nearby, boundary-count, distances, radius-comparison | crud-demo | | |
| symptoms | / | match, analyze, seed | | |
| ratings | :hospitalId/mine | :hospitalId | | |
| user | saved | saved/:hospitalId | | |
| admin | pending, all, hospitals/:id, activity, users, quality, quality/compare/:id | | approve/:id, reject/:id, enable/:id, disable/:id, users/:id/promote | delete/:id |
| notifications | / | | read-all, :id/read | |

Hospital nearby/search requests use lng, lat and radius in meters. Search also accepts category. District spatial queries accept district. The spatial CRUD demo mutates data and belongs in development use.

### Review and management

GET /api/hospitals/:id?review=1 returns private review details to the listing owner. Include the numeric revision in edit and decision requests. Rejection requires a nonblank reason of at most 1,000 characters. HTTP 409 means refresh and review the latest version.

GET /api/admin/all accepts q, district, owner, status, specialty, active, emergency, duplicates, quality and page. Results contain 20 listings per page. Duplicate detection compares normalized names and addresses. It requires human review.

Enable, disable and delete require the displayed revision. Disable and delete require a reason, and delete also requires confirmName matching the hospital name. Deletion cleans ratings, bookmarks and management links and retains a ManagementEvent audit record. Approval never clears a visibility restriction.

GET /api/notifications returns recipient-scoped paginated history and unread count. Hospital admins and superadmins can mark their own notifications read, individually or in bulk.

## Project layout

- index.js — Express entry point and router mounting
- models/ — Hospital, Boundary, User, Symptom, Rating, ManagementEvent, Notification
- routes/ — Auth, discovery, spatial queries, matching, ratings, bookmarks, administration and notifications
- middleware/ — JWT role guards and image upload
- utils/ — Token, revision and notification helpers
- data/ — District boundaries
- test/ — Offline and MongoDB integration checks

## Refresh token lifecycle

Login inserts a new family with an atomic update pipeline. Rotation filters by user ID and a refreshTokens element matching tokenHash, familyId and unexpired expiresAt. The update filters the current array and appends the successor. A missing consumed hash returns 401 and revokes its family atomically. Separate families are preserved. Legacy refresh JWTs without a family require sign-in again; only their exact hash is removed.

Logout verifies the refresh JWT, removes its whole family and clears the cookie using matching attributes. A failed database revocation returns 503. Previously issued access JWTs remain usable until their original expiry. The me endpoint returns profile information without issuing tokens. Cross-tab requests can still race and trigger strict family invalidation. A lost rotation response can require sign-in again.

## Testing

Run the authentication scripts with disposable signing secrets configured:

    node test/refreshToken.test.js
    node test/adminAccess.test.js

With a local replica set running on port 27017 (or set TEST_MONGO_PORT), run:

    node test/stagedReviews.integration.js
    node test/management.integration.js
    node test/refreshLifecycle.integration.js

Integration tests create disposable databases on loopback. The npm test script is still a placeholder. testSpatial.js connects to the configured MongoDB and should not be run against production.

## Optional local Docker environment

Docker Desktop with Linux containers and Docker Compose runs the backend and a single-node MongoDB replica set. The frontend still uses npm. Review free disk space and Docker Desktop's disk image location before the first build because images and volumes are stored inside that image.

From the backend repository root in PowerShell, create a local configuration once:

~~~powershell
if (!(Test-Path .env.docker)) {
  $local = Get-Content .env.docker.example -Raw
  $local = $local.Replace('replace-with-local-access-secret', [guid]::NewGuid().ToString())
  $local = $local.Replace('replace-with-local-refresh-secret', [guid]::NewGuid().ToString())
  $local | Set-Content .env.docker -Encoding ascii
}
docker compose up --build -d
docker compose ps
~~~

The backend is available at http://localhost:5000. Compose fixes MONGO_URI to the local kidsure_docker database on mongo:27017 and initializes the kidsure-rs replica set. The backend starts after the database is primary. The local database has no initial user or hospital seed data. Google login, Groq and Cloudinary require their optional development configuration; basic password authentication and database operations work with these fields blank. Keep .env.docker private.

Start the frontend separately with VITE_API_URL=http://localhost:5000 and npm run dev. Stop any other backend occupying port 5000 before starting Compose. The existing development database and the hosted database use their own configurations.

For a host-side MongoDB client, use mongodb://127.0.0.1:27018/kidsure_docker?directConnection=true&replicaSet=kidsure-rs. The replica advertises the Compose hostname mongo, so use directConnection for host access.

The authentication integration test expects a loopback MongoDB address. Run it in an ephemeral container sharing the local MongoDB container's network:

~~~powershell
$mongo = docker compose ps -q mongo
docker run --rm --network "container:$mongo" kidsure-local-backend node test/refreshLifecycle.integration.js
~~~

To pause services without removing their containers, use docker compose stop. To remove this project's containers and network while retaining its MongoDB named volume, use docker compose down. Restart with docker compose up -d. Removing the volume destroys its local database, so avoid the -v option unless intentionally discarding local data. Docker system df reports usage; it does not measure the exact Windows virtual disk allocation.

## Local geospatial benchmarks

The reproducible script [benchmarks/geospatial.mjs](benchmarks/geospatial.mjs) compares the fixed-radius nearby query ($near with a 2dsphere index) with a forced collection scan and application-level Haversine distance calculation. Both paths use the same approved/active visibility filter, longitude/latitude coordinates, radius in meters, nearest-first ordering and 20-result limit. Ordered result IDs, spherical distances (0.01 m tolerance), radius boundaries and empty results are checked before timings.

The experiment uses synthetic Tamil Nadu city clusters, fixed seed 20261231, and 1,000, 10,000 and 100,000 records in isolated databases on local Docker MongoDB 8.0.12 (Node.js 22.19.0, Mongoose 9.3.3). Each location/radius pair uses three warm-up pairs and 30 sequential measured pairs, alternating method order. Client-observed latency uses performance.now(); MongoDB executionStats is collected separately. The Haversine baseline includes full-document fetching, transfer, BSON decoding, distance calculation and sorting. The indexed path returns at most 20 documents.

### Recorded Coimbatore results

Local synthetic measurements in milliseconds (median / p95).

| Records | Radius | Equivalent results | Indexed | Full scan + Haversine | Indexed / scan documents examined |
|---:|---:|---:|---:|---:|---:|
| 1,000 | 10 km | 1 | 2.282 / 4.312 | 11.061 / 15.178 | 4 / 1,000 |
| 1,000 | 50 km | 20 | 2.526 / 3.267 | 11.048 / 12.326 | 75 / 1,000 |
| 10,000 | 10 km | 20 | 3.538 / 5.345 | 118.724 / 163.672 | 71 / 10,000 |
| 10,000 | 50 km | 20 | 2.719 / 5.142 | 116.896 / 141.267 | 89 / 10,000 |
| 100,000 | 10 km | 20 | 2.740 / 5.319 | 1,280.867 / 1,531.336 | 60 / 100,000 |
| 100,000 | 50 km | 20 | 2.590 / 3.879 | 1,251.386 / 1,444.842 | 60 / 100,000 |

At 100,000 records, each Coimbatore radius returned 20 identically ordered hospital IDs across both methods, with the indexed query examining 60 documents versus 100,000 for the full scan, as reported by executionStats. MongoDB selected GEO_NEAR_2DSPHERE on location_2dsphere. The full scan's server-side explain returns all eligible documents; the application then filters and limits them.

The generator correlates the Chennai cluster with pending approval status, so Chennai queries returned zero results. The successful Coimbatore scenarios above have populated results. The timings describe warmed, sequential, local synthetic queries and depend on document shape, filter selectivity, cache, hardware and radius. They exclude HTTP, authentication, Mongoose hydration and automatic radius expansion. Production API latency and universal performance guarantees cannot be inferred from these measurements.

### Reproduce locally

Start the existing local Docker environment as described above. From the backend repository root, choose a fresh run ID and run once per dataset size (1000, 10000, 100000). Check available Docker disk space before and during each run; stop if the host drive storing Docker data falls below 10 GiB. Save results outside the repository.

~~~powershell
$run = [guid]::NewGuid().ToString('N').Substring(0,12)
$size = 1000
$results = Join-Path ([System.IO.Path]::GetTempPath()) "kidsure-geo-$run-$size.json"
Get-Content -Raw benchmarks/geospatial.mjs | docker compose exec -T -e BENCH_SIZE=$size -e BENCH_RUN_ID=$run backend node --input-type=module | Set-Content -Encoding utf8 $results
if ($LASTEXITCODE -ne 0) { throw 'Benchmark failed' }
if ((Get-Content -Raw $results | ConvertFrom-Json).status -ne 'complete') { throw 'Incomplete results' }

# After recording results, remove only this synthetic benchmark database.
Get-Content -Raw benchmarks/geospatial.mjs | docker compose exec -T -e BENCH_SIZE=$size -e BENCH_RUN_ID=$run -e BENCH_ACTION=cleanup backend node --input-type=module
if ($LASTEXITCODE -ne 0) { throw 'Benchmark cleanup failed' }
~~~

The script connects only to the local Compose MongoDB service and uses a dedicated database named for the run ID and size. Cleanup verifies the marker, document count and collection identities before dropping that database. Raw results and detailed reports remain local.

## Deployment

The backend is hosted on Render and connects to MongoDB Atlas. Configure secrets in the hosting environment. Deploy the backend before the matching Vercel frontend, particularly for revision and notification API changes. Check the deployed commit and root health response before testing the UI.
