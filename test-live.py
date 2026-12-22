#!/usr/bin/env python3
"""线上端到端冒烟：建房→两人加入→填时间→推荐→投票→定方案→地址搜索"""
import json, os, sys, urllib.request

BASE = os.environ.get('BASE', 'https://meetup.quyitingpipo.workers.dev')
fails = 0
def check(name, cond, extra=''):
    global fails
    print(('PASS ' if cond else 'FAIL ') + name + (' ' + str(extra) if extra else ''))
    if not cond: fails += 1
def call(path, body=None, headers=None):
    import subprocess
    cmd = ['curl', '-s', '--max-time', '90', BASE + path, '-H', 'content-type: application/json']
    for k, v in (headers or {}).items(): cmd += ['-H', f'{k}: {v}']
    if body is not None: cmd += ['-X', 'POST', '-d', json.dumps(body)]
    out = subprocess.run(cmd, capture_output=True, text=True).stdout
    return 200, json.loads(out)

_, c = call('/api/rooms', {'title':'线上测试聚餐','category':'food','candidateDates':['2026-12-26','2026-12-27'],'durationHours':2,'expectedCount':3,'preferenceText':'安静 好停车','retentionHours':168})
check('建房', c.get('ok'), c.get('code'))
code, owner = c['code'], {'x-owner-token': c['ownerToken']}
_, s = call('/api/rooms/' + code)
check('未加入只看摘要', s['room']['joined'] is False and 'members' not in s['room'])
_, a = call(f'/api/rooms/{code}/join', {'name':'小明','latitude':30.2741,'longitude':120.1551,'locationName':'西湖区','transport':'transit','budget':100}, owner)
check('房主加入', a.get('ok') and a['room']['viewerIsOwner'])
ah = {'x-member-token': a['memberToken'], **owner}
_, b = call(f'/api/rooms/{code}/join', {'name':'小红','latitude':30.3084,'longitude':120.2100,'locationName':'拱墅区','transport':'driving','budget':150})
check('朋友加入', b.get('ok') and len(b['room']['members']) == 2)
check('第2人自动推荐', b.get('autoRecommended') and len(b['room']['venues']) > 0, b['room']['venues'][0]['name'] if b['room']['venues'] else '')
check('保留期限与偏好', b['room'].get('retentionHours') == 168 and b['room'].get('preferenceText') == '安静 好停车')
bh = {'x-member-token': b['memberToken']}
call(f'/api/rooms/{code}/availability', {'date':'2026-12-26','ranges':[{'start':'12:00','end':'14:00'},{'start':'17:00','end':'22:00'}]}, ah)
_, av = call(f'/api/rooms/{code}/availability', {'date':'2026-12-26','ranges':[{'start':'18:00','end':'21:00'}]}, bh)
check('时间建议', av['room']['suggestions'] and av['room']['suggestions'][0]['availableCount'] == 2, av['room']['suggestions'][:1])
_, rec = call(f'/api/rooms/{code}/recommend', {'goal':'max'}, bh)
venues = rec.get('room', {}).get('venues', [])
check('推荐地点', rec.get('ok') and venues, [(v['name'], v['maxMinutes']) for v in venues[:3]] if venues else rec.get('message'))
src = rec.get('room', {}).get('venueSource') or {}
check('高德真实路线', src.get('provider') == 'amap' and venues and venues[0].get('realRouteCount', 0) > 0, src.get('label'))
vid = venues[0]['id'] if venues else ''
_, vote = call(f'/api/rooms/{code}/vote', {'venueId': vid}, bh)
check('投票', vote.get('ok') and len(vote['room']['votes'][vid]) == 1)
_, fg = call(f'/api/rooms/{code}/final', {'venueId': vid}, bh)
check('非房主不能定方案', not fg.get('ok'))
_, fin = call(f'/api/rooms/{code}/final', {'venueId': vid, 'date':'2026-12-26', 'time':'18:30'}, ah)
check('房主定方案', fin.get('ok') and fin['room']['final']['time'] == '18:30', fin.get('room', {}).get('final'))
_, geo = call('/api/geocode?q=' + urllib.parse.quote('杭州西湖'))
check('地址搜索', geo.get('ok') and geo['results'], geo.get('results', [{}])[0].get('name', '')[:30] if geo.get('results') else geo.get('message'))
# ---- 第二批 ----
_, att1 = call(f'/api/rooms/{code}/attendance', {'status':'yes'}, bh)
_, att2 = call(f'/api/rooms/{code}/attendance', {'status':'maybe'}, ah)
check('参加意向', att1.get('ok') and len(att2['room']['attendance']) == 2)
_, same = call(f'/api/rooms/{code}/final', {'venueId': vid, 'date':'2026-12-26', 'time':'18:30'}, ah)
check('重复定相同方案不清意向', len(same['room']['attendance']) == 2)
_, changed = call(f'/api/rooms/{code}/final', {'time':'19:00'}, ah)
check('方案变更清意向', changed['room']['attendance'] == {} and changed['room']['final']['time'] == '19:00')
_, upd = call(f'/api/rooms/{code}/member', {'name':'小红','latitude':30.32,'longitude':120.22,'locationName':'拱墅区','transport':'driving','budget':150}, bh)
check('成员变化推荐待更新', upd['room'].get('venuesStale') is True and len(upd['room']['venues']) > 0)
_, nom = call(f'/api/rooms/{code}/nominate', {'name':'我家楼下小馆','latitude':30.28,'longitude':120.17}, bh)
manual = [v for v in nom['room']['venues'] if v['source'] == 'manual']
check('手动添加地点', nom.get('ok') and manual)
_, rm_bad = call(f'/api/rooms/{code}/remove-nomination', {'venueId': manual[0]['id']}, ah)  # 房主可删
check('房主删提名', rm_bad.get('ok') and not [v for v in rm_bad['room']['venues'] if v['source']=='manual'])
_, end_bad = call(f'/api/rooms/{code}/end', {}, bh)
check('非房主不能结束', not end_bad.get('ok'))
_, ended = call(f'/api/rooms/{code}/end', {}, ah)
check('房主结束聚会', ended.get('ok') and ended['room']['ended'])
_, vote_after = call(f'/api/rooms/{code}/vote', {'venueId': vid}, bh)
check('结束后不能投票', not vote_after.get('ok'))
_, leave = call(f'/api/rooms/{code}/leave', {}, bh)
_, after_leave = call('/api/rooms/' + code, headers=ah)
check('退出聚会删成员', leave.get('ok') and len(after_leave['room']['members']) == 1)
_, dele = call(f'/api/rooms/{code}/delete', {}, ah)
_, gone = call('/api/rooms/' + code)
check('删除聚会', dele.get('ok') and not gone.get('ok'))
print('\n' + (f'{fails} 项失败' if fails else '全部通过'), '测试房间码', code)
sys.exit(1 if fails else 0)
