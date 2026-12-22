// 约在哪 · Where to Meet — 网页版 Worker
// 前端静态资源走 Workers Static Assets，/api/* 走这里，房间数据存 D1。
// 身份：无账号系统。建房发 ownerToken，加入发 memberToken，服务端只存 token 的 SHA-256。

const CODE_CHARS = '23456789ABCDEFGHKMNPQRSTUVWXYZ'
const CATEGORIES = ['food', 'cinema', 'coffee', 'fun']
const TRANSPORTS = ['transit', 'driving', 'walking', 'bicycle']
const ROOM_TTL_MS = 30 * 24 * 60 * 60 * 1000
const MAX_MEMBERS = 8

const SPEEDS = { transit: 19, driving: 25, walking: 4.5, bicycle: 12 } // km/h
const FIXED_MINUTES = { transit: 10, driving: 5, walking: 0, bicycle: 0 }

// OSM 标签映射（无 Key 的地点来源；接高德时替换 searchVenues 即可）
const OSM_FILTERS = {
  food: ['["amenity"~"^(restaurant|fast_food|food_court)$"]'],
  coffee: ['["amenity"="cafe"]'],
  cinema: ['["amenity"="cinema"]'],
  fun: ['["amenity"~"^(theatre|nightclub|bar|pub)$"]', '["leisure"~"^(bowling_alley|amusement_arcade)$"]']
}

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' }
  })
}
function fail(message, status = 400) { return json({ ok: false, message }, status) }

function genCode() {
  const buf = new Uint8Array(6)
  crypto.getRandomValues(buf)
  return [...buf].map((b) => CODE_CHARS[b % CODE_CHARS.length]).join('')
}
function genToken() {
  const buf = new Uint8Array(24)
  crypto.getRandomValues(buf)
  return [...buf].map((b) => b.toString(16).padStart(2, '0')).join('')
}
function genId(prefix) { return prefix + '-' + genToken().slice(0, 10) }
async function sha256(text) {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text))
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('')
}

let schemaReady = null
function ensureSchema(db) {
  if (!schemaReady) {
    schemaReady = db.batch([
      db.prepare('CREATE TABLE IF NOT EXISTS rooms (code TEXT PRIMARY KEY, data TEXT NOT NULL, version INTEGER NOT NULL DEFAULT 1, expires_at INTEGER NOT NULL)'),
      db.prepare('CREATE TABLE IF NOT EXISTS tokens (token_hash TEXT PRIMARY KEY, room_code TEXT NOT NULL, member_id TEXT NOT NULL DEFAULT \'\', is_owner INTEGER NOT NULL DEFAULT 0)'),
      db.prepare('CREATE TABLE IF NOT EXISTS users (id TEXT PRIMARY KEY, username TEXT UNIQUE NOT NULL, pass_hash TEXT NOT NULL, display_name TEXT DEFAULT \'\', avatar_emoji TEXT DEFAULT \'\', avatar_color TEXT DEFAULT \'\', created_at INTEGER NOT NULL)'),
      db.prepare('CREATE TABLE IF NOT EXISTS sessions (token_hash TEXT PRIMARY KEY, user_id TEXT NOT NULL, expires_at INTEGER NOT NULL)')
    ])
  }
  return schemaReady
}

async function loadRoom(db, code) {
  const row = await db.prepare('SELECT data, version, expires_at FROM rooms WHERE code = ?').bind(code).first()
  if (!row) return null
  if (row.expires_at < Date.now()) return { expired: true }
  return { room: JSON.parse(row.data), version: row.version }
}

// 乐观锁保存：version 不匹配说明有人刚改过，调用方重试整个读-改-写
async function saveRoom(db, room, version) {
  const res = await db.prepare('UPDATE rooms SET data = ?, version = version + 1 WHERE code = ? AND version = ?')
    .bind(JSON.stringify(room), room.code, version).run()
  return res.meta.changes === 1
}

async function mutateRoom(db, code, fn, { allowEnded = false } = {}) {
  for (let attempt = 0; attempt < 5; attempt++) {
    const loaded = await loadRoom(db, code)
    if (!loaded) return { error: fail('聚会码不存在，请检查后重试', 404) }
    if (loaded.expired) return { error: fail('这个聚会已过期', 410) }
    if (loaded.room.ended && !allowEnded) return { error: fail('这个聚会已结束，不能再修改了') }
    const result = fn(loaded.room)
    if (result && result.error) return result
    if (await saveRoom(db, loaded.room, loaded.version)) return { room: loaded.room, extra: result && result.extra }
  }
  return { error: fail('刚有人在同时修改，请重试', 409) }
}

// ---- 账号（用户名+密码，PBKDF2；登录可选，游客令牌照常可用）----
async function hashPassword(password, saltHex) {
  const salt = saltHex ? Uint8Array.from(saltHex.match(/../g).map((h) => parseInt(h, 16)))
    : crypto.getRandomValues(new Uint8Array(16))
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(password), 'PBKDF2', false, ['deriveBits'])
  const bits = await crypto.subtle.deriveBits({ name: 'PBKDF2', salt, iterations: 100000, hash: 'SHA-256' }, key, 256)
  const hex = (buf) => [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('')
  return hex(salt) + ':' + hex(bits)
}
async function verifyPassword(password, stored) {
  const [salt, expected] = String(stored || '').split(':')
  if (!salt || !expected) return false
  const actual = (await hashPassword(password, salt)).split(':')[1]
  let diff = actual.length ^ expected.length
  for (let i = 0; i < Math.min(actual.length, expected.length); i++) diff |= actual.charCodeAt(i) ^ expected.charCodeAt(i)
  return diff === 0
}
async function sessionUser(db, request) {
  const token = request.headers.get('x-session-token') || ''
  if (!token) return null
  const row = await db.prepare(
    'SELECT u.id, u.username, u.display_name, u.avatar_emoji, u.avatar_color FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.token_hash = ? AND s.expires_at > ?')
    .bind(await sha256(token), Date.now()).first()
  return row || null
}
function userView(u) {
  return { id: u.id, username: u.username, displayName: u.display_name || '', avatarEmoji: u.avatar_emoji || '', avatarColor: u.avatar_color || '' }
}
async function newSession(db, userId) {
  const token = genToken() + genToken()
  await db.prepare('INSERT INTO sessions (token_hash, user_id, expires_at) VALUES (?, ?, ?)')
    .bind(await sha256(token), userId, Date.now() + 90 * 24 * 3600 * 1000).run()
  return token
}

async function authFor(db, code, request) {
  const memberToken = request.headers.get('x-member-token') || ''
  const ownerToken = request.headers.get('x-owner-token') || ''
  const auth = { memberId: '', isOwner: false }
  for (const [token, kind] of [[memberToken, 'member'], [ownerToken, 'owner']]) {
    if (!token) continue
    const row = await db.prepare('SELECT member_id, is_owner FROM tokens WHERE token_hash = ? AND room_code = ?')
      .bind(await sha256(token), code).first()
    if (!row) continue
    if (kind === 'member' && row.member_id) auth.memberId = row.member_id
    if (row.is_owner) auth.isOwner = true
  }
  const user = await sessionUser(db, request)
  if (user) {
    auth.userId = user.id
    const loaded = await loadRoom(db, code)
    if (loaded && loaded.room) {
      if (loaded.room.ownerUserId === user.id) auth.isOwner = true
      const mine = loaded.room.members.find((m) => m.userId === user.id)
      if (mine && !auth.memberId) auth.memberId = mine.id
    }
  }
  return auth
}

function isValidDate(s) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s || '')) return false
  const d = new Date(s + 'T00:00:00Z')
  return !isNaN(d) && d.toISOString().slice(0, 10) === s
}
function isValidTime(s) { return /^([01]\d|2[0-3]):[0-5]\d$/.test(s || '') }
function toMinutes(t) { const [h, m] = t.split(':').map(Number); return h * 60 + m }
function toTime(min) { return String(Math.floor(min / 60)).padStart(2, '0') + ':' + String(min % 60).padStart(2, '0') }

function normalizeMemberInput(body) {
  const name = String(body.name || '').trim().slice(0, 12)
  const lat = Number(body.latitude), lng = Number(body.longitude)
  if (!name) throw new Error('请填写你的名字')
  if (!Number.isFinite(lat) || lat < -90 || lat > 90 || !Number.isFinite(lng) || lng < -180 || lng > 180) {
    throw new Error('请选择你的出发位置')
  }
  return {
    name,
    latitude: lat,
    longitude: lng,
    locationName: String(body.locationName || '').trim().slice(0, 80),
    transport: TRANSPORTS.includes(body.transport) ? body.transport : 'transit',
    budget: Math.max(0, Math.min(2000, Math.round(Number(body.budget) || 0))),
    avatarEmoji: [...String(body.avatarEmoji || '')].slice(0, 2).join(''),
    avatarColor: /^#[0-9a-fA-F]{6}$/.test(body.avatarColor || '') ? body.avatarColor : ''
  }
}

// ---- 推荐计算 ----
function distanceKm(a, b) {
  const rad = (v) => v * Math.PI / 180
  const dLat = rad(b.latitude - a.latitude), dLng = rad(b.longitude - a.longitude)
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(rad(a.latitude)) * Math.cos(rad(b.latitude)) * Math.sin(dLng / 2) ** 2
  return 6371 * 2 * Math.atan2(Math.sqrt(h), Math.sqrt(1 - h))
}
function estimateMinutes(km, transport) {
  const mode = TRANSPORTS.includes(transport) ? transport : 'transit'
  // 直线距离乘绕路系数 1.3 再按速度估算，明确标注为估算
  return Math.max(4, Math.round(km * 1.3 / SPEEDS[mode] * 60 + FIXED_MINUTES[mode]))
}
function midpoint(members) {
  const n = members.length || 1
  return {
    latitude: members.reduce((s, m) => s + m.latitude, 0) / n,
    longitude: members.reduce((s, m) => s + m.longitude, 0) / n
  }
}
function candidateOrigins(members) {
  const center = midpoint(members)
  let pair = [members[0], members[1]], spread = 0
  for (const a of members) for (const b of members) {
    const d = distanceKm(a, b)
    if (d > spread) { spread = d; pair = [a, b] }
  }
  if (spread < 5) return [center]
  return [center, ...pair.map((m) => ({
    latitude: (center.latitude + m.latitude) / 2,
    longitude: (center.longitude + m.longitude) / 2
  }))]
}

const NOMINATIM_KEYWORDS = { food: '餐厅', coffee: '咖啡', cinema: '电影院', fun: 'KTV' }

// Overpass 不通时的兜底：Nominatim 关键词 + 视图框搜索
async function searchVenuesNominatim(origins, category) {
  const keyword = NOMINATIM_KEYWORDS[category] || '餐厅'
  const seen = new Map()
  for (const o of origins) {
    const d = 0.07 // 约 7km
    const viewbox = [o.longitude - d, o.latitude + d, o.longitude + d, o.latitude - d].join(',')
    const res = await fetch('https://nominatim.openstreetmap.org/search?format=jsonv2&limit=30&countrycodes=cn&accept-language=zh&bounded=1&viewbox=' +
      viewbox + '&q=' + encodeURIComponent(keyword), {
      headers: { 'user-agent': 'meetup-web/1.0 (where-to-meet)' },
      signal: AbortSignal.timeout(15000)
    })
    if (!res.ok) throw new Error('nominatim ' + res.status)
    for (const r of await res.json()) {
      const lat = Number(r.lat), lng = Number(r.lon)
      if (!r.name || !Number.isFinite(lat) || !Number.isFinite(lng)) continue
      const key = r.name + '|' + lat.toFixed(3) + '|' + lng.toFixed(3)
      if (seen.has(key)) continue
      seen.set(key, {
        id: 'nom-' + r.osm_type + '-' + r.osm_id,
        name: String(r.name).slice(0, 60),
        address: String(r.display_name || '').split(',').slice(1, 3).join(' ').trim(),
        latitude: lat, longitude: lng, category, source: 'osm'
      })
    }
  }
  return [...seen.values()]
}

// ---- 高德 Web 服务（配置 AMAP_KEY 后启用；坐标 GCJ-02 与 WGS-84 互转）----
const AMAP_TYPES = { food: '050000', coffee: '050500', cinema: '080601', fun: '080300' }
const GCJ_A = 6378245.0, GCJ_EE = 0.00669342162296594323
function gcjDelta(lat, lng) {
  const tLat = (x, y) => -100 + 2 * x + 3 * y + 0.2 * y * y + 0.1 * x * y + 0.2 * Math.sqrt(Math.abs(x)) +
    (20 * Math.sin(6 * x * Math.PI) + 20 * Math.sin(2 * x * Math.PI)) * 2 / 3 +
    (20 * Math.sin(y * Math.PI) + 40 * Math.sin(y / 3 * Math.PI)) * 2 / 3 +
    (160 * Math.sin(y / 12 * Math.PI) + 320 * Math.sin(y * Math.PI / 30)) * 2 / 3
  const tLng = (x, y) => 300 + x + 2 * y + 0.1 * x * x + 0.1 * x * y + 0.1 * Math.sqrt(Math.abs(x)) +
    (20 * Math.sin(6 * x * Math.PI) + 20 * Math.sin(2 * x * Math.PI)) * 2 / 3 +
    (20 * Math.sin(x * Math.PI) + 40 * Math.sin(x / 3 * Math.PI)) * 2 / 3 +
    (150 * Math.sin(x / 12 * Math.PI) + 300 * Math.sin(x / 30 * Math.PI)) * 2 / 3
  const dLat = tLat(lng - 105, lat - 35), dLng = tLng(lng - 105, lat - 35)
  const radLat = lat / 180 * Math.PI
  const magic = 1 - GCJ_EE * Math.sin(radLat) ** 2
  return {
    dLat: dLat * 180 / ((GCJ_A * (1 - GCJ_EE)) / (magic * Math.sqrt(magic)) * Math.PI),
    dLng: dLng * 180 / (GCJ_A / Math.sqrt(magic) * Math.cos(radLat) * Math.PI)
  }
}
function outOfChina(lat, lng) { return lng < 72.004 || lng > 137.8347 || lat < 0.8293 || lat > 55.8271 }
function wgsToGcj(lat, lng) {
  if (outOfChina(lat, lng)) return { latitude: lat, longitude: lng }
  const { dLat, dLng } = gcjDelta(lat, lng)
  return { latitude: lat + dLat, longitude: lng + dLng }
}
function gcjToWgs(lat, lng) {
  if (outOfChina(lat, lng)) return { latitude: lat, longitude: lng }
  const { dLat, dLng } = gcjDelta(lat, lng)
  return { latitude: lat - dLat, longitude: lng - dLng }
}

async function amapGet(env, path, params) {
  const all = { ...params, key: env.AMAP_KEY }
  if (env.AMAP_SK) {
    try {
      const sorted = Object.keys(all).sort().map((k) => k + '=' + all[k]).join('&') + env.AMAP_SK
      const digest = await crypto.subtle.digest('MD5', new TextEncoder().encode(sorted))
      all.sig = [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('')
    } catch { /* 签名失败则不带 sig 试一次 */ }
  }
  const qs = Object.entries(all).map(([k, v]) => k + '=' + encodeURIComponent(v)).join('&')
  const res = await fetch('https://restapi.amap.com' + path + '?' + qs, { signal: AbortSignal.timeout(12000) })
  if (!res.ok) throw new Error('amap http ' + res.status)
  const data = await res.json()
  if (String(data.status) !== '1') throw new Error('amap ' + (data.info || data.infocode || 'error'))
  return data
}

async function searchVenuesAmap(env, origins, category) {
  const seen = new Map()
  for (const o of origins) {
    const gcj = wgsToGcj(o.latitude, o.longitude)
    const data = await amapGet(env, '/v3/place/around', {
      location: gcj.longitude.toFixed(6) + ',' + gcj.latitude.toFixed(6),
      types: AMAP_TYPES[category] || AMAP_TYPES.food,
      radius: 6000, offset: 25, page: 1, extensions: 'all', sortrule: 'distance'
    })
    for (const poi of data.pois || []) {
      if (!poi.name || !poi.location) continue
      const [lng, lat] = poi.location.split(',').map(Number)
      if (!Number.isFinite(lat) || !Number.isFinite(lng)) continue
      const wgs = gcjToWgs(lat, lng)
      const id = 'amap-' + poi.id
      if (seen.has(id)) continue
      const biz = poi.biz_ext || {}
      seen.set(id, {
        id, name: String(poi.name).slice(0, 60),
        address: [poi.pname, poi.cityname, poi.adname, poi.address].filter((x) => x && typeof x === 'string').join(' '),
        latitude: wgs.latitude, longitude: wgs.longitude, category, source: 'amap',
        cityCode: typeof poi.citycode === 'string' ? poi.citycode : '',
        rating: Number(biz.rating) || null,
        price: Number(biz.cost) || null,
        tags: typeof poi.type === 'string' ? poi.type : '',
        openingText: typeof biz.open_time === 'string' ? biz.open_time : (typeof biz.opentime2 === 'string' ? biz.opentime2 : '')
      })
    }
  }
  return [...seen.values()]
}

async function amapRouteMinutes(env, member, venue) {
  const from = wgsToGcj(member.latitude, member.longitude)
  const to = wgsToGcj(venue.latitude, venue.longitude)
  const origin = from.longitude.toFixed(6) + ',' + from.latitude.toFixed(6)
  const destination = to.longitude.toFixed(6) + ',' + to.latitude.toFixed(6)
  let seconds = null
  if (member.transport === 'driving') {
    const d = await amapGet(env, '/v3/direction/driving', { origin, destination, strategy: 10, extensions: 'base' })
    seconds = Number(d.route && d.route.paths && d.route.paths[0] && d.route.paths[0].duration)
  } else if (member.transport === 'walking') {
    const d = await amapGet(env, '/v3/direction/walking', { origin, destination, extensions: 'base' })
    seconds = Number(d.route && d.route.paths && d.route.paths[0] && d.route.paths[0].duration)
  } else if (member.transport === 'bicycle') {
    const d = await amapGet(env, '/v4/direction/bicycling', { origin, destination })
    seconds = Number(d.data && d.data.paths && d.data.paths[0] && d.data.paths[0].duration)
  } else {
    if (!venue.cityCode) return null
    const d = await amapGet(env, '/v3/direction/transit/integrated', { origin, destination, city: venue.cityCode, cityd: venue.cityCode, strategy: 0 })
    const transits = d.route && d.route.transits
    if (transits && transits.length) seconds = Math.min(...transits.map((t) => Number(t.duration)).filter(Number.isFinite))
  }
  if (!Number.isFinite(seconds) || seconds <= 0) return null
  return Math.max(1, Math.round(seconds / 60))
}

// 给排名靠前的候选补真实路线，失败的保留估算并标注
async function enrichRealRoutes(env, room, scored) {
  const top = scored.venues.slice(0, 12)
  const jobs = []
  for (const venue of top) {
    for (const member of room.members) {
      jobs.push(async () => {
        // 高德个人 Key 有 QPS 限制，失败等一会儿重试一次
        for (let attempt = 0; attempt < 2; attempt++) {
          try {
            const mins = await amapRouteMinutes(env, member, venue)
            if (mins && scored.routes[venue.id] && scored.routes[venue.id][member.id]) {
              scored.routes[venue.id][member.id].minutes = mins
              scored.routes[venue.id][member.id].real = true
            }
            return
          } catch {
            if (attempt === 0) await new Promise((r) => setTimeout(r, 600))
          }
        }
      })
    }
  }
  for (let i = 0; i < jobs.length; i += 3) await Promise.all(jobs.slice(i, i + 3).map((j) => j()))
  // 用真实时间重算指标并重排
  for (const venue of scored.venues) {
    const minutes = room.members.map((m) => scored.routes[venue.id][m.id].minutes)
    venue.maxMinutes = Math.max(...minutes)
    venue.totalMinutes = minutes.reduce((s, v) => s + v, 0)
    venue.spreadMinutes = venue.maxMinutes - Math.min(...minutes)
    venue.realRouteCount = room.members.filter((m) => scored.routes[venue.id][m.id].real).length
  }
  const goal = room.goal || 'max'
  scored.venues.sort((a, b) => {
    const key = (v) => (goal === 'total' ? v.totalMinutes : goal === 'spread' ? v.spreadMinutes * 2 + v.maxMinutes : v.maxMinutes * 2 + v.totalMinutes / room.members.length)
      - (v.prefMatches ? v.prefMatches.length * 5 : 0) + (v.budgetPenalty || 0) + (v.realRouteCount ? 0 : 3)
    return key(a) - key(b)
  })
  return scored
}

async function searchVenuesOSM(origins, category) {
  const filters = OSM_FILTERS[category] || OSM_FILTERS.food
  const parts = []
  for (const o of origins) {
    for (const f of filters) {
      parts.push(`nwr${f}["name"](around:6000,${o.latitude.toFixed(5)},${o.longitude.toFixed(5)});`)
    }
  }
  const query = `[out:json][timeout:20];(${parts.join('')});out center 80;`
  const endpoints = ['https://overpass-api.de/api/interpreter']
  let lastErr = null
  for (const url of endpoints) {
    try {
      const res = await fetch(url, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded', 'user-agent': 'meetup-web/1.0 (where-to-meet)' },
        body: 'data=' + encodeURIComponent(query),
        signal: AbortSignal.timeout(9000)
      })
      if (!res.ok) throw new Error('overpass ' + res.status)
      const data = await res.json()
      const seen = new Map()
      for (const el of data.elements || []) {
        const name = el.tags && el.tags.name
        const lat = el.lat ?? (el.center && el.center.lat)
        const lng = el.lon ?? (el.center && el.center.lon)
        if (!name || !Number.isFinite(lat) || !Number.isFinite(lng)) continue
        const key = name + '|' + lat.toFixed(3) + '|' + lng.toFixed(3)
        if (seen.has(key)) continue
        seen.set(key, {
          id: 'osm-' + el.type + '-' + el.id,
          name: String(name).slice(0, 60),
          address: [el.tags['addr:street'], el.tags['addr:housenumber']].filter(Boolean).join(' '),
          latitude: lat, longitude: lng, category, source: 'osm'
        })
      }
      const venues = [...seen.values()]
      if (venues.length) return venues
      lastErr = new Error('overpass empty')
    } catch (err) { lastErr = err }
  }
  console.warn('Overpass 不可用，改用 Nominatim 兜底:', lastErr && lastErr.message)
  return searchVenuesNominatim(origins, category)
}

function scoreVenues(room, venues, goal) {
  const members = room.members
  const routes = {}
  const scored = venues.map((venue) => {
    routes[venue.id] = {}
    const minutes = members.map((m) => {
      const km = distanceKm(m, venue)
      const mins = estimateMinutes(km, m.transport)
      routes[venue.id][m.id] = { minutes: mins, km: Math.round(km * 10) / 10 }
      return mins
    })
    const max = Math.max(...minutes)
    const total = minutes.reduce((s, v) => s + v, 0)
    const spread = max - Math.min(...minutes)
    let key = goal === 'total' ? total : goal === 'spread' ? spread * 2 + max : max * 2 + total / members.length
    // 偏好匹配（只认地点资料里有明确线索的，不编造）
    const prefText = room.preferenceText || ''
    const evidence = [venue.name, venue.address, venue.tags].filter(Boolean).join(' ')
    const prefMatches = []
    for (const [label, want, has] of [
      ['安静', /安静|清静|不吵/, /安静|清静|静谧/],
      ['包间', /包间|包厢/, /包间|包厢/],
      ['停车', /停车|车位/, /停车/],
      ['靠窗', /靠窗/, /靠窗/],
      ['户外', /户外|露台/, /户外|露台|花园/]
    ]) {
      if (want.test(prefText) && !new RegExp('(不要|无需|不需要)' + label).test(prefText) && has.test(evidence)) prefMatches.push(label)
    }
    key -= prefMatches.length * 5
    // 预算：人均明显超大家平均预算的往后排（不直接剔除）
    const budgets = members.map((m) => m.budget).filter((b) => b > 0)
    const avgBudget = budgets.length ? budgets.reduce((a, b) => a + b, 0) / budgets.length : 0
    let overBudget = false, budgetPenalty = 0
    if (avgBudget && venue.price && venue.price > avgBudget * 1.2) {
      overBudget = true
      budgetPenalty = Math.min(20, (venue.price - avgBudget) / 10)
      key += budgetPenalty
    }
    return { ...venue, maxMinutes: max, totalMinutes: total, spreadMinutes: spread, sortKey: key, prefMatches, overBudget, budgetPenalty }
  })
  scored.sort((a, b) => a.sortKey - b.sortKey)
  const top = scored.slice(0, 50)
  const topRoutes = {}
  for (const v of top) topRoutes[v.id] = routes[v.id]
  return { venues: top.map(({ sortKey, ...v }) => v), routes: topRoutes }
}

// ---- 时间建议 ----
function timeSuggestions(room) {
  const duration = (room.durationHours || 2) * 60
  // 中国时区今天的日期与当前分钟数，当天建议预留通勤时间
  const nowCn = new Date(Date.now() + 8 * 3600 * 1000)
  const todayCn = nowCn.toISOString().slice(0, 10)
  const nowMinutes = nowCn.getUTCHours() * 60 + nowCn.getUTCMinutes()
  const topVenue = (room.venues || [])[0]
  const commuteBuffer = topVenue && room.routes && room.routes[topVenue.id]
    ? Math.max(...room.members.map((m) => (room.routes[topVenue.id][m.id] || {}).minutes || 30))
    : 30
  const suggestions = []
  for (const date of room.candidateDates) {
    const answered = room.members.filter((m) =>
      (m.availabilityByDate && m.availabilityByDate[date]) || (m.unavailableDates || []).includes(date))
    if (!answered.length) continue
    let best = null
    const earliest = date === todayCn ? Math.max(8 * 60, nowMinutes + commuteBuffer) : 8 * 60
    for (let start = Math.ceil(earliest / 30) * 30; start + duration <= 23 * 60; start += 30) {
      const end = start + duration
      const available = room.members.filter((m) => {
        const ranges = (m.availabilityByDate || {})[date] || []
        // 并集覆盖：把时段合并后看是否完整盖住 [start,end]
        const merged = ranges.map((r) => [toMinutes(r.start), toMinutes(r.end)]).sort((a, b) => a[0] - b[0])
        let coveredUntil = start
        for (const [s, e] of merged) {
          if (s <= coveredUntil && e > coveredUntil) coveredUntil = e
        }
        return coveredUntil >= end
      }).length
      if (available > 0 && (!best || available > best.availableCount)) {
        best = { date, start: toTime(start), end: toTime(end), availableCount: available, answeredCount: answered.length }
      }
    }
    if (best) suggestions.push(best)
  }
  return suggestions.sort((a, b) => b.availableCount - a.availableCount)
}

function roomView(room, auth) {
  const joined = Boolean(auth.memberId) || auth.isOwner
  if (!joined) {
    return {
      code: room.code, title: room.title, category: room.category,
      candidateDates: room.candidateDates, durationHours: room.durationHours,
      expectedCount: room.expectedCount, memberCount: room.members.length, ended: Boolean(room.ended),
      final: room.final ? { date: room.final.date, time: room.final.time, venueName: room.final.venueName } : null,
      joined: false
    }
  }
  return {
    ...room,
    joined: true,
    viewerMemberId: auth.memberId,
    viewerIsOwner: auth.isOwner,
    suggestions: timeSuggestions(room)
  }
}

// 生成推荐并保存（手动刷新与第 2 人加入自动首次推荐共用）
async function generateAndSaveRecommendations(db, env, code, room, goal) {
  const origins = candidateOrigins(room.members)
  let venues, provider = 'osm'
  if (env.AMAP_KEY) {
    try { venues = await searchVenuesAmap(env, origins, room.category); provider = 'amap' }
    catch (err) { console.warn('高德搜索失败，改用 OSM:', err.message) }
  }
  if (!venues || !venues.length) {
    venues = await searchVenuesOSM(origins, room.category)
    provider = 'osm'
  }
  const manual = room.venues.filter((v) => v.source === 'manual')
  const merged = [...manual, ...venues.filter((v) => !manual.some((m) => m.name === v.name))]
  if (!merged.length) throw new Error('附近没搜到合适的地点，可以手动添加一个大家熟悉的地点')
  let scored = scoreVenues(room, merged, goal)
  if (env.AMAP_KEY) {
    try { scored = await enrichRealRoutes(env, { ...room, goal }, scored) }
    catch (err) { console.warn('真实路线补全失败，保留估算:', err.message) }
  }
  const realCount = scored.venues.reduce((sum, v) => sum + (v.realRouteCount || 0), 0)
  const label = provider === 'amap'
    ? (realCount ? '高德地点 · 前列候选为真实路线时间' : '高德地点 · 通勤为估算')
    : 'OpenStreetMap 地点 · 通勤为估算'
  const result = await mutateRoom(db, code, (fresh) => {
    const sameMembers = fresh.members.length === room.members.length &&
      fresh.members.every((m, i) => m.id === room.members[i].id && m.latitude === room.members[i].latitude)
    const finalScored = sameMembers ? scored : scoreVenues(fresh, merged, goal)
    fresh.venues = finalScored.venues
    fresh.routes = finalScored.routes
    fresh.goal = goal
    fresh.venuesStale = false
    fresh.venueSource = { label, provider, at: Date.now() }
  })
  if (result.error) throw new Error('保存推荐失败，请重试')
  return result.room
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url)
    if (!url.pathname.startsWith('/api/')) return env.ASSETS.fetch(request)
    const db = env.DB
    await ensureSchema(db)
    const seg = url.pathname.split('/').filter(Boolean) // ['api','rooms',code?,action?]
    const method = request.method
    const body = method === 'POST' ? await request.json().catch(() => ({})) : {}

    try {
      // 地址搜索代理（Nominatim，免 Key）
      if (seg[1] === 'weather' && method === 'GET') {
        if (!env.AMAP_KEY) return json({ ok: true, casts: [] })
        const lat = Number(url.searchParams.get('lat')), lng = Number(url.searchParams.get('lng'))
        if (!Number.isFinite(lat) || !Number.isFinite(lng)) return fail('坐标无效')
        try {
          const g = wgsToGcj(lat, lng)
          const regeo = await amapGet(env, '/v3/geocode/regeo', { location: `${g.longitude},${g.latitude}` })
          const adcode = regeo.regeocode && regeo.regeocode.addressComponent && regeo.regeocode.addressComponent.adcode
          if (!adcode) return json({ ok: true, casts: [] })
          const w = await amapGet(env, '/v3/weather/weatherInfo', { city: adcode, extensions: 'all' })
          const casts = (w.forecasts && w.forecasts[0] && w.forecasts[0].casts) || []
          return json({ ok: true, city: (w.forecasts && w.forecasts[0] && w.forecasts[0].city) || '', casts })
        } catch (err) {
          console.warn('天气查询失败:', err.message)
          return json({ ok: true, casts: [] })
        }
      }

      if (seg[1] === 'geocode' && method === 'GET') {
        const q = (url.searchParams.get('q') || '').trim().slice(0, 80)
        if (!q) return fail('请输入地址关键词')
        if (env.AMAP_KEY) {
          try {
            const data = await amapGet(env, '/v3/assistant/inputtips', { keywords: q, datatype: 'poi' })
            const results = (data.tips || []).filter((t) => t.location).slice(0, 6).map((t) => {
              const [lng, lat] = t.location.split(',').map(Number)
              const wgs = gcjToWgs(lat, lng)
              return { name: [t.name, t.district, t.address].filter((x) => x && typeof x === 'string').join(' '), latitude: wgs.latitude, longitude: wgs.longitude }
            })
            if (results.length) return json({ ok: true, results })
          } catch (err) { console.warn('高德地址搜索失败，改用 Nominatim:', err.message) }
        }
        const res = await fetch('https://nominatim.openstreetmap.org/search?format=jsonv2&limit=6&countrycodes=cn&accept-language=zh&q=' + encodeURIComponent(q), {
          headers: { 'user-agent': 'meetup-web/1.0 (where-to-meet)' },
          signal: AbortSignal.timeout(10000)
        })
        if (!res.ok) return fail('地址搜索暂时不可用', 502)
        const list = await res.json()
        return json({ ok: true, results: list.map((r) => ({ name: r.display_name, latitude: Number(r.lat), longitude: Number(r.lon) })) })
      }

      if (seg[1] === 'auth') {
        const action = seg[2] || ''
        if ((action === 'register' || action === 'login') && method === 'POST') {
          const username = String(body.username || '').trim().toLowerCase()
          const password = String(body.password || '')
          if (!/^[a-z0-9_\u4e00-\u9fa5]{3,20}$/.test(username)) return fail('用户名需 3–20 位（字母/数字/下划线/中文）')
          if (password.length < 8) return fail('密码至少 8 位')
          if (action === 'register') {
            const user = { id: genId('user'), username, pass_hash: await hashPassword(password),
              display_name: String(body.displayName || '').trim().slice(0, 12),
              avatar_emoji: [...String(body.avatarEmoji || '')].slice(0, 2).join(''),
              avatar_color: /^#[0-9a-fA-F]{6}$/.test(body.avatarColor || '') ? body.avatarColor : '',
              created_at: Date.now() }
            try {
              await db.prepare('INSERT INTO users (id, username, pass_hash, display_name, avatar_emoji, avatar_color, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
                .bind(user.id, user.username, user.pass_hash, user.display_name, user.avatar_emoji, user.avatar_color, user.created_at).run()
            } catch (err) {
              if (/UNIQUE|constraint/i.test(String(err && err.message))) return fail('这个用户名已被注册，换一个或直接登录')
              throw err
            }
            return json({ ok: true, sessionToken: await newSession(db, user.id), user: userView(user) })
          }
          const row = await db.prepare('SELECT * FROM users WHERE username = ?').bind(username).first()
          if (!row || !(await verifyPassword(password, row.pass_hash))) return fail('用户名或密码不对', 401)
          return json({ ok: true, sessionToken: await newSession(db, row.id), user: userView(row) })
        }
        const user = await sessionUser(db, request)
        if (!user) return fail('请先登录', 401)
        if (action === 'me' && method === 'GET') return json({ ok: true, user: userView(user) })
        if (action === 'logout' && method === 'POST') {
          await db.prepare('DELETE FROM sessions WHERE token_hash = ?').bind(await sha256(request.headers.get('x-session-token') || '')).run()
          return json({ ok: true })
        }
        if (action === 'profile' && method === 'POST') {
          await db.prepare('UPDATE users SET display_name = ?, avatar_emoji = ?, avatar_color = ? WHERE id = ?')
            .bind(String(body.displayName || '').trim().slice(0, 12),
              [...String(body.avatarEmoji || '')].slice(0, 2).join(''),
              /^#[0-9a-fA-F]{6}$/.test(body.avatarColor || '') ? body.avatarColor : '', user.id).run()
          const row = await db.prepare('SELECT * FROM users WHERE id = ?').bind(user.id).first()
          return json({ ok: true, user: userView(row) })
        }
        if (action === 'link' && method === 'POST') {
          // 把这台设备上已有的游客身份绑到账号（凭原令牌验证）
          let linked = 0
          for (const item of (Array.isArray(body.rooms) ? body.rooms : []).slice(0, 50)) {
            const code = String(item.code || '').toUpperCase()
            if (!/^[A-Z0-9]{6}$/.test(code)) continue
            const a = await authFor(db, code, new Request(request.url, { headers: {
              'x-member-token': item.memberToken || '', 'x-owner-token': item.ownerToken || '' } }))
            if (!a.memberId && !a.isOwner) continue
            const res = await mutateRoom(db, code, (room) => {
              if (a.isOwner && !room.ownerUserId) room.ownerUserId = user.id
              const mine = room.members.find((m) => m.id === a.memberId)
              if (mine && !mine.userId) mine.userId = user.id
            }, { allowEnded: true })
            if (!res.error) linked++
          }
          return json({ ok: true, linked })
        }
        if (action === 'my-rooms' && method === 'GET') {
          const rows = await db.prepare('SELECT data FROM rooms WHERE expires_at > ? ORDER BY expires_at DESC LIMIT 200').bind(Date.now()).all()
          const mine = []
          for (const row of rows.results || []) {
            const room = JSON.parse(row.data)
            if (room.ownerUserId === user.id || room.members.some((m) => m.userId === user.id)) {
              mine.push({ code: room.code, title: room.title })
            }
          }
          return json({ ok: true, rooms: mine })
        }
        return fail('接口不存在', 404)
      }

      if (seg[1] !== 'rooms') return fail('接口不存在', 404)

      // 建房
      if (!seg[2] && method === 'POST') {
        const title = String(body.title || '').trim().slice(0, 40)
        if (!title) return fail('请填写聚会名称')
        const category = CATEGORIES.includes(body.category) ? body.category : 'food'
        const dates = [...new Set((Array.isArray(body.candidateDates) ? body.candidateDates : []).filter(isValidDate))].slice(0, 3)
        if (!dates.length) return fail('请至少选择一个候选日期')
        const durationHours = [1, 2, 3].includes(Number(body.durationHours)) ? Number(body.durationHours) : 2
        const expectedCount = Math.max(0, Math.min(MAX_MEMBERS, Math.round(Number(body.expectedCount) || 0)))
        const retentionHours = [1, 24, 168, 720].includes(Number(body.retentionHours)) ? Number(body.retentionHours) : 720
        const preferenceText = String(body.preferenceText || '').trim().slice(0, 60)
        const ownerToken = genToken()
        const creator = await sessionUser(db, request)
        for (let i = 0; i < 5; i++) {
          const code = genCode()
          const room = {
            code, title, category, candidateDates: dates, durationHours,
            expectedCount: expectedCount >= 2 ? expectedCount : 0,
            createdAt: Date.now(), expiresAt: Date.now() + retentionHours * 3600 * 1000, retentionHours, preferenceText, venuesStale: false,
            members: [], venues: [], venueSource: null, routes: {}, votes: {}, final: null, goal: 'max',
            attendance: {}, planRevision: 0, ended: false, ownerUserId: creator ? creator.id : ''
          }
          try {
            await db.batch([
              db.prepare('INSERT INTO rooms (code, data, version, expires_at) VALUES (?, ?, 1, ?)').bind(code, JSON.stringify(room), room.expiresAt),
              db.prepare('INSERT INTO tokens (token_hash, room_code, member_id, is_owner) VALUES (?, ?, \'\', 1)').bind(await sha256(ownerToken), code)
            ])
            return json({ ok: true, code, ownerToken, room: roomView(room, { memberId: '', isOwner: true }) })
          } catch (err) {
            if (!/UNIQUE|constraint/i.test(String(err && err.message))) throw err
          }
        }
        return fail('建房失败，请重试', 500)
      }

      const code = String(seg[2] || '').toUpperCase()
      if (!/^[A-Z0-9]{6}$/.test(code)) return fail('聚会码格式不正确', 404)
      const action = seg[3] || ''
      const auth = await authFor(db, code, request)

      if (!action && method === 'GET') {
        const loaded = await loadRoom(db, code)
        if (!loaded) return fail('聚会码不存在，请检查后重试', 404)
        if (loaded.expired) return fail('这个聚会已过期', 410)
        return json({ ok: true, room: roomView(loaded.room, auth) })
      }

      if (action === 'join' && method === 'POST') {
        if (auth.memberId) return fail('你已经加入了这个聚会')
        let input
        try { input = normalizeMemberInput(body) } catch (err) { return fail(err.message) }
        const member = { id: genId('member'), ...input, userId: auth.userId || '', availabilityByDate: {}, unavailableDates: [], joinedAt: Date.now() }
        const memberToken = genToken()
        const result = await mutateRoom(db, code, (room) => {
          if (room.members.length >= MAX_MEMBERS) return { error: fail('这个聚会人数已满（最多 8 人）') }
          room.members.push(member)
          if (room.venues.length) room.venuesStale = true // 成员变化，旧推荐待更新
        })
        if (result.error) return result.error
        await db.prepare('INSERT INTO tokens (token_hash, room_code, member_id, is_owner) VALUES (?, ?, ?, ?)')
          .bind(await sha256(memberToken), code, member.id, auth.isOwner ? 1 : 0).run()
        const newAuth = { memberId: member.id, isOwner: auth.isOwner }
        let finalRoom = result.room
        let autoRecommended = false
        // 第 2 人加入自动生成首次推荐；失败不影响加入，房间页可手动重试
        if (finalRoom.members.length === 2 && !finalRoom.ended) {
          try {
            finalRoom = await generateAndSaveRecommendations(db, env, code, finalRoom, finalRoom.goal || 'max')
            autoRecommended = true
          } catch (err) { console.warn('自动首次推荐失败:', err.message) }
        }
        return json({ ok: true, memberToken, memberId: member.id, autoRecommended, room: roomView(finalRoom, newAuth) })
      }

      // 以下操作要求已加入（房主未加入时只能定方案/看房间）
      const requireMember = () => auth.memberId ? null : fail('请先加入聚会', 403)

      if (action === 'member' && method === 'POST') {
        const denied = requireMember(); if (denied) return denied
        let input
        try { input = normalizeMemberInput(body) } catch (err) { return fail(err.message) }
        const result = await mutateRoom(db, code, (room) => {
          const me = room.members.find((m) => m.id === auth.memberId)
          if (!me) return { error: fail('成员不存在', 404) }
          Object.assign(me, input)
          if (room.venues.length) room.venuesStale = true
        })
        if (result.error) return result.error
        return json({ ok: true, room: roomView(result.room, auth) })
      }

      if (action === 'availability' && method === 'POST') {
        const denied = requireMember(); if (denied) return denied
        const date = String(body.date || '')
        const unavailable = body.unavailable === true
        const ranges = (Array.isArray(body.ranges) ? body.ranges : []).slice(0, 5)
        for (const r of ranges) {
          if (!isValidTime(r.start) || !isValidTime(r.end) || r.start >= r.end) return fail('可用时间格式不正确')
        }
        const result = await mutateRoom(db, code, (room) => {
          if (!room.candidateDates.includes(date)) return { error: fail('请选择候选日期') }
          const me = room.members.find((m) => m.id === auth.memberId)
          if (!me) return { error: fail('成员不存在', 404) }
          me.availabilityByDate = me.availabilityByDate || {}
          me.unavailableDates = (me.unavailableDates || []).filter((d) => d !== date)
          if (unavailable) {
            delete me.availabilityByDate[date]
            me.unavailableDates.push(date)
          } else {
            me.availabilityByDate[date] = ranges.map((r) => ({ start: r.start, end: r.end }))
          }
        })
        if (result.error) return result.error
        return json({ ok: true, room: roomView(result.room, auth) })
      }

      if (action === 'recommend' && method === 'POST') {
        const denied = requireMember(); if (denied) return denied
        const loaded = await loadRoom(db, code)
        if (!loaded || loaded.expired) return fail('聚会不存在或已过期', 404)
        if (loaded.room.ended) return fail('这个聚会已结束，不能再修改了')
        if (loaded.room.members.length < 2) return fail('至少 2 人提交位置后才能推荐')
        const goal = ['max', 'total', 'spread'].includes(body.goal) ? body.goal : 'max'
        try {
          const updated = await generateAndSaveRecommendations(db, env, code, loaded.room, goal)
          return json({ ok: true, room: roomView(updated, auth) })
        } catch (err) {
          return fail(err.message || '地点搜索暂时不可用，请稍后重试', 502)
        }
      }

      if (action === 'nominate' && method === 'POST') {
        const denied = requireMember(); if (denied) return denied
        const name = String(body.name || '').trim().slice(0, 60)
        const lat = Number(body.latitude), lng = Number(body.longitude)
        if (!name) return fail('请填写地点名称')
        if (!Number.isFinite(lat) || !Number.isFinite(lng)) return fail('请在地图上选点')
        const venue = { id: genId('manual'), name, address: String(body.address || '').slice(0, 120), latitude: lat, longitude: lng, category: 'manual', source: 'manual', addedBy: auth.memberId }
        const result = await mutateRoom(db, code, (room) => {
          if (room.venues.filter((v) => v.source === 'manual').length >= 8) return { error: fail('手动添加的地点最多 8 个') }
          if (room.venues.some((v) => v.name === name && distanceKm(v, venue) < 0.03)) return { error: fail('这个地点已经在候选里了') }
          const all = [...room.venues, venue]
          const scored = scoreVenues(room, all, room.goal || 'max')
          room.venues = scored.venues
          room.routes = scored.routes
        })
        if (result.error) return result.error
        return json({ ok: true, room: roomView(result.room, auth) })
      }

      if (action === 'vote' && method === 'POST') {
        const denied = requireMember(); if (denied) return denied
        const venueId = String(body.venueId || '')
        const result = await mutateRoom(db, code, (room) => {
          if (!room.venues.some((v) => v.id === venueId)) return { error: fail('地点不存在') }
          room.votes = room.votes || {}
          const list = room.votes[venueId] || []
          room.votes[venueId] = list.includes(auth.memberId)
            ? list.filter((id) => id !== auth.memberId)
            : [...list, auth.memberId]
        })
        if (result.error) return result.error
        return json({ ok: true, room: roomView(result.room, auth) })
      }

      if (action === 'final' && method === 'POST') {
        if (!auth.isOwner) return fail('只有发起人能确定最终方案', 403)
        const result = await mutateRoom(db, code, (room) => {
          const venue = room.venues.find((v) => v.id === body.venueId)
          if (body.venueId && !venue) return { error: fail('地点不存在') }
          const date = body.date ? String(body.date) : (room.final && room.final.date) || ''
          const time = body.time ? String(body.time) : (room.final && room.final.time) || ''
          if (date && !room.candidateDates.includes(date)) return { error: fail('请选择候选日期') }
          if (time && !isValidTime(time)) return { error: fail('时间格式不正确') }
          const next = {
            venueId: venue ? venue.id : (room.final && room.final.venueId) || '',
            venueName: venue ? venue.name : (room.final && room.final.venueName) || '',
            latitude: venue ? venue.latitude : (room.final && room.final.latitude) || null,
            longitude: venue ? venue.longitude : (room.final && room.final.longitude) || null,
            date, time, at: Date.now()
          }
          const prev = room.final || {}
          const changed = prev.venueId !== next.venueId || (prev.date || '') !== next.date || (prev.time || '') !== next.time
          room.final = next
          // 方案真的变了，旧的参加意向作废，大家重新确认；重复定相同方案不影响
          if (changed) { room.planRevision = (room.planRevision || 0) + 1; room.attendance = {} }
        })
        if (result.error) return result.error
        return json({ ok: true, room: roomView(result.room, auth) })
      }

      if (action === 'attendance' && method === 'POST') {
        const denied = requireMember(); if (denied) return denied
        const status = String(body.status || '')
        if (!['yes', 'maybe', 'no'].includes(status)) return fail('请选择参加、待定或不参加')
        const result = await mutateRoom(db, code, (room) => {
          const f = room.final
          if (!f || !f.venueId || !f.date || !f.time) return { error: fail('方案还没定完，定好地点和时间后再确认参加') }
          room.attendance = room.attendance || {}
          room.attendance[auth.memberId] = status
        })
        if (result.error) return result.error
        return json({ ok: true, room: roomView(result.room, auth) })
      }

      if (action === 'remove-nomination' && method === 'POST') {
        const denied = requireMember(); if (denied) return denied
        const venueId = String(body.venueId || '')
        const result = await mutateRoom(db, code, (room) => {
          const venue = room.venues.find((v) => v.id === venueId)
          if (!venue || venue.source !== 'manual') return { error: fail('只能删除成员手动添加的地点') }
          if (venue.addedBy !== auth.memberId && !auth.isOwner) return { error: fail('只有添加者和发起人能删除这个地点', 403) }
          if (room.final && room.final.venueId === venueId) return { error: fail('这个地点已定为最终地点，先换一个再删') }
          room.venues = room.venues.filter((v) => v.id !== venueId)
          delete room.routes[venueId]
          if (room.votes) delete room.votes[venueId]
        })
        if (result.error) return result.error
        return json({ ok: true, room: roomView(result.room, auth) })
      }

      if (action === 'end' && method === 'POST') {
        if (!auth.isOwner) return fail('只有发起人能结束聚会', 403)
        const result = await mutateRoom(db, code, (room) => { room.ended = true }, { allowEnded: true })
        if (result.error) return result.error
        return json({ ok: true, room: roomView(result.room, auth) })
      }

      if (action === 'leave' && method === 'POST') {
        const denied = requireMember(); if (denied) return denied
        const result = await mutateRoom(db, code, (room) => {
          room.members = room.members.filter((m) => m.id !== auth.memberId)
          if (room.attendance) delete room.attendance[auth.memberId]
          for (const vid of Object.keys(room.votes || {})) {
            room.votes[vid] = room.votes[vid].filter((id) => id !== auth.memberId)
          }
          if (room.venues.length) room.venuesStale = true
        }, { allowEnded: true })
        if (result.error) return result.error
        await db.prepare('DELETE FROM tokens WHERE room_code = ? AND member_id = ?').bind(code, auth.memberId).run()
        return json({ ok: true, left: true })
      }

      if (action === 'delete' && method === 'POST') {
        if (!auth.isOwner) return fail('只有发起人能删除聚会', 403)
        const loaded = await loadRoom(db, code)
        if (!loaded || loaded.expired) return fail('聚会不存在或已过期', 404)
        await db.batch([
          db.prepare('DELETE FROM rooms WHERE code = ?').bind(code),
          db.prepare('DELETE FROM tokens WHERE room_code = ?').bind(code)
        ])
        return json({ ok: true, deleted: true })
      }

      return fail('接口不存在', 404)
    } catch (err) {
      console.error(err)
      return fail('服务暂时不可用，请稍后重试', 500)
    }
  }
}
