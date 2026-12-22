// 本地端到端冒烟测试：建房 → 两人加入 → 填时间 → 推荐 → 投票 → 定方案
const BASE = process.env.BASE || 'http://127.0.0.1:8799'
let failures = 0
const check = (name, cond, extra = '') => { console.log((cond ? 'PASS' : 'FAIL') + ' ' + name + (extra ? ' ' + extra : '')); if (!cond) failures++ }
async function call(path, { method = 'GET', body, headers = {} } = {}) {
  const res = await fetch(BASE + path, { method, headers: { 'content-type': 'application/json', ...headers }, body: body ? JSON.stringify(body) : undefined })
  return { status: res.status, data: await res.json().catch(() => ({})) }
}

const home = await fetch(BASE + '/')
check('首页可打开', home.status === 200 && (await home.text()).includes('约在哪'))

const created = await call('/api/rooms', { method: 'POST', body: { title: '测试聚餐', category: 'food', candidateDates: ['2026-12-26', '2026-12-27'], durationHours: 2, expectedCount: 3 } })
check('建房', created.data.ok && /^[A-Z0-9]{6}$/.test(created.data.code), created.data.code)
const code = created.data.code
const ownerH = { 'x-owner-token': created.data.ownerToken }

const summary = await call('/api/rooms/' + code)
check('未加入只看摘要', summary.data.room.joined === false && !summary.data.room.members)

const joinA = await call(`/api/rooms/${code}/join`, { method: 'POST', headers: ownerH, body: { name: '小明', latitude: 30.2741, longitude: 120.1551, locationName: '西湖区', transport: 'transit', budget: 100 } })
check('房主加入', joinA.data.ok && joinA.data.room.viewerIsOwner === true)
const aH = { 'x-member-token': joinA.data.memberToken, ...ownerH }

const joinB = await call(`/api/rooms/${code}/join`, { method: 'POST', body: { name: '小红', latitude: 30.3084, longitude: 120.2100, locationName: '拱墅区', transport: 'driving', budget: 150 } })
check('朋友加入', joinB.data.ok && joinB.data.room.members.length === 2)
const bH = { 'x-member-token': joinB.data.memberToken }

const dup = await call(`/api/rooms/${code}/join`, { method: 'POST', headers: bH, body: { name: '小红', latitude: 30.3, longitude: 120.2 } })
check('重复加入被拒', dup.data.ok === false)

await call(`/api/rooms/${code}/availability`, { method: 'POST', headers: aH, body: { date: '2026-12-26', ranges: [{ start: '17:00', end: '22:00' }] } })
const availB = await call(`/api/rooms/${code}/availability`, { method: 'POST', headers: bH, body: { date: '2026-12-26', ranges: [{ start: '18:00', end: '21:00' }] } })
check('时间建议生成', availB.data.room.suggestions.length > 0 && availB.data.room.suggestions[0].availableCount === 2, JSON.stringify(availB.data.room.suggestions[0]))

const rec = await call(`/api/rooms/${code}/recommend`, { method: 'POST', headers: bH, body: { goal: 'max' } })
check('推荐地点', rec.data.ok && rec.data.room.venues.length > 0, rec.data.ok ? rec.data.room.venues.slice(0, 3).map(v => v.name + '(' + v.maxMinutes + 'min)').join(', ') : rec.data.message)
const venueId = rec.data.room?.venues[0]?.id

const vote = await call(`/api/rooms/${code}/vote`, { method: 'POST', headers: bH, body: { venueId } })
check('投票', vote.data.ok && vote.data.room.votes[venueId].length === 1)

const finalByGuest = await call(`/api/rooms/${code}/final`, { method: 'POST', headers: bH, body: { venueId } })
check('非房主不能定方案', finalByGuest.data.ok === false)

const final = await call(`/api/rooms/${code}/final`, { method: 'POST', headers: aH, body: { venueId, date: '2026-12-26', time: '18:30' } })
check('房主定方案', final.data.ok && final.data.room.final.venueName && final.data.room.final.time === '18:30')

const geo = await call('/api/geocode?q=' + encodeURIComponent('杭州西湖'))
check('地址搜索', geo.data.ok && geo.data.results.length > 0, geo.data.results?.[0]?.name?.slice(0, 30))

console.log(failures ? `\n${failures} 项失败` : '\n全部通过')
process.exit(failures ? 1 : 0)
