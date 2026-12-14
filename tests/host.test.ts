/*! Copyright (c) 2026 iinukami and contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { CURRENT_HOST, HOST_20261214, HISTORY_HOST, MINIMUM_HOST, RAW_TITLE, RAW_DESCRIPTION, RAW_COMMENT, RAW_SUBTITLE, RAW_AUDIO, RAW_DANMAKU,
  RAW_NOTIFICATION_REPLY, RAW_NOTIFICATION_LIKE, RAW_THREAD_ROOT, RAW_THREAD_REPLY, PRIVATE_NOTIFICATION_CURSOR,
  PRIVATE_QUERY, ERROR_SECRET, PRIVATE_MEDIA_REF, SYNTHETIC_COOKIE, VIDEO_ID, VIDEO_URL, hostFixture, installVision, installAddressPolicyFixture, until, diskText } from './host-fixture.ts';

const deadline = { timeout: 40000 };
const prefix = '/plugins/surf/bilibili';
const callSpec = (name: string, args: unknown = {}) => ({ id: 'synthetic-' + name, name, arguments: JSON.stringify(args) });
const readTools = ['bilibili_browse', 'bilibili_search', 'bilibili_open', 'bilibili_comments', 'bilibili_subtitles', 'bilibili_notifications', 'bilibili_replies', 'bilibili_danmaku'];

for (const baseline of [CURRENT_HOST, HOST_20261214, MINIMUM_HOST]) {
  test(`isolated host ${baseline}: dependency, settings authentication and explicit compatibility`, deadline, async t => {
    const f = await hostFixture(t, baseline), current = baseline !== MINIMUM_HOST;
    const parent = f.app.runtime.records.get('surf'), child = f.app.runtime.records.get('surf/bilibili');
    assert.notEqual(parent.execution.pid, child.execution.pid);
    assert.equal(child.manifest.depends.includes('surf'), true);
    assert.ok(f.names().includes('bilibili_status'));
    for (const name of readTools) assert.equal(f.names().includes(name), current, name);
    assert.equal(f.names().includes('bilibili_watch'), false);
    assert.equal(f.names().includes('bilibili_mark_history'), current);
    const status = await f.service().status();
    assert.equal(status.ready, current);
    assert.equal(status.audioEnabled, false);
    assert.equal(status.historySyncEnabled, false);
    assert.equal(status.danmakuEnabled, false);
    assert.equal(status.autoRefreshEnabled, false);
    for (const enabled of Object.values(status.interactions)) assert.equal(enabled, false);
    for (const path of ['/config', '/state', '/settings']) {
      assert.equal((await fetch(f.baseUrl + prefix + path, { signal: AbortSignal.timeout(4000) })).status, 401);
      assert.equal((await f.request(prefix + path)).status, 200);
    }
    assert.equal((await f.service('bilibili-test-fixture').stats()).calls.length, 0, 'loading/settings cannot access Bilibili');
    const state: any = await (await f.request(prefix + '/config')).json();
    const changed = await f.request(prefix + '/config', { revision: state.revision, config: { ...state.config, audioEnabled: true } });
    assert.equal(changed.status, 200, await changed.text());
    const conflict = await f.request(prefix + '/config', { revision: state.revision, config: state.config });
    assert.equal(conflict.status, 409);
    const publicState: any = await (await f.request(prefix + '/state')).json();
    assert.equal(Object.hasOwn(publicState, 'cookie'), false);
    assert.equal(Object.hasOwn(publicState.account ?? {}, 'cookie'), false);
    if (current) {
      for (const name of readTools) assert.equal(f.app.tools.entries.get(name).transientResult, true);
      assert.equal(f.app.tools.entries.get('bilibili_mark_history').transientResult, true);
      assert.equal(f.app.tools.entries.get('bilibili_mark_history').danger, 'full');
    }
    else {
      await installVision(f);
      assert.equal(f.names().includes('bilibili_watch'), false, 'old host cannot expose media as persistent JSON');
      assert.equal(f.app.runtime.records.get('surf/bilibili').status, 'active');
    }
    assert.equal(f.requests.length, 0, 'startup/status/settings cannot invoke a model');
    await f.assertPrivate();
  });
}

test('recommended browsing uses the parent address policy across isolated processes without sharing credentials', deadline, async t => {
  const f = await hostFixture(t, HOST_20261214);
  await installAddressPolicyFixture(f);
  const parent = f.app.runtime.records.get('surf').local.get('surf'), network = f.service('bilibili-network-fixture');
  assert.notEqual(f.app.runtime.records.get('surf').execution.pid, f.app.runtime.records.get('surf/bilibili').execution.pid);
  const result = await f.call('bilibili_browse', { source: 'recommended' });
  assert.equal(result.result.status, 'ok'); assert.equal(result.result.data.items[0].title, RAW_TITLE);
  const evidence = { hostname: 'api.bilibili.com', addresses: [{ address: '198.18.0.4', family: 4 }, { address: '198.18.0.5', family: 4 }] };
  assert.deepEqual((await parent.policyStats()).decisions, [evidence], 'the parent receives only the hostname and DNS answers');
  const allowed = await network.stats();
  assert.deepEqual(allowed.dns, ['api.bilibili.com']); assert.equal(allowed.calls.length, 1);
  assert.equal(allowed.calls[0].address, '198.18.0.5'); assert.equal(allowed.calls[0].family, 4);
  assert.equal(allowed.calls[0].servername, 'api.bilibili.com'); assert.equal(allowed.calls[0].cookie, SYNTHETIC_COOKIE);
  assert.equal(new URL(allowed.calls[0].url).pathname, '/x/web-interface/wbi/index/top/feed/rcmd');
  assert.ok(new URL(allowed.calls[0].url).search, 'the real request query stays inside the consumer');
  await parent.setAllowed(false);
  const blocked = await f.call('bilibili_browse', { source: 'recommended', page: 2 });
  assert.equal(blocked.result.error.code, 'unsafe_url');
  assert.deepEqual((await parent.policyStats()).decisions, [evidence, evidence]);
  const denied = await network.stats();
  assert.deepEqual(denied.dns, ['api.bilibili.com', 'api.bilibili.com']); assert.equal(denied.calls.length, 1, 'a refused decision cannot dispatch or retry');
  assert.equal(f.requests.length, 0); await f.assertPrivate();
});

test('danmaku and renewal remain available while removed coin actions cannot cross the host boundary', deadline, async t => {
  const f = await hostFixture(t), fixture = f.service('bilibili-test-fixture');
  const state: any = await (await f.request(prefix + '/state')).json();
  assert.equal((await f.request(prefix + '/login/import', { revision: state.account.revision, cookie: SYNTHETIC_COOKIE, refreshToken: 'SYNTHETIC_REFRESH_OLD' })).status, 200);
  const videoRef = (await f.call('bilibili_open', { target: VIDEO_ID })).result.data.videoRef;
  assert.equal((await f.call('bilibili_danmaku', { videoRef })).result.error.code, 'danmaku_disabled');
  const args = { action: 'coin', videoRef, coinCount: 2, operationId: 'synthetic-coin' };
  const callsBeforeCoin = (await fixture.stats()).calls.length;
  assert.equal((await f.call('bilibili_interact', args)).result.error.code, 'invalid_input');
  assert.equal((await fixture.stats()).calls.length, callsBeforeCoin);
  const schema = f.app.tools.entries.get('bilibili_interact').schema;
  assert.equal(schema.properties.action.enum.includes('coin'), false);
  assert.equal(Object.hasOwn(schema.properties, 'coinCount'), false);
  const settings: any = await (await f.request(prefix + '/config')).json();
  assert.equal(Object.hasOwn(settings.config.interactions, 'coin'), false);
  assert.equal((await f.request(prefix + '/config', { revision: settings.revision, config: {
    interactions: { coin: true } } })).status, 400);
  assert.equal((await f.request(prefix + '/config', { revision: settings.revision, config: { ...settings.config,
    danmakuEnabled: true, autoRefreshEnabled: true } })).status, 200);
  let publicState: any = await (await f.request(prefix + '/state')).json();
  assert.equal(publicState.renewal.available, true); assert.equal((await fixture.stats()).calls.some((c: string) => c.startsWith('refresh:')), false, 'settings/status must not renew');
  const danmaku = await f.call('bilibili_danmaku', { videoRef });
  assert.equal(danmaku.result.data.items[0].text, RAW_DANMAKU); assert.equal(danmaku.result.data.untrusted, true);
  publicState = await (await f.request(prefix + '/state')).json(); assert.equal(publicState.renewal.status, 'refreshed');
  assert.equal((await f.app.tools.call('bilibili_interact', args, { id: f.sessionId, permission: 'ask' })).ok, false);
  assert.equal((await fixture.stats()).submissions.length, 0);
  const callsAfterRenewal = (await fixture.stats()).calls.length;
  assert.equal((await f.call('bilibili_interact', args)).result.error.code, 'invalid_input');
  const stats = await fixture.stats(); assert.equal(stats.submissions.length, 0);
  assert.equal(stats.calls.length, callsAfterRenewal);
  assert.equal(stats.calls.filter((c: string) => c === 'refresh:renew').length, 1); assert.equal(f.requests.length, 0);
  const experiences = (await f.app.memoryEngine.inspect(f.sessionId)).items.filter((r: any) => r.origin?.action === 'coin');
  assert.equal(experiences.length, 0);
  for (const marker of ['SYNTHETIC_REFRESH_OLD', 'SYNTHETIC_REFRESH_NEXT', 'SYNTHETIC_ROTATED_SESSION']) assert.equal(JSON.stringify(publicState).includes(marker), false);
  const pluginData = await diskText(join(f.bilibili, 'data')); assert.equal(pluginData.includes(RAW_DANMAKU), false);
  await f.assertPrivate([videoRef, 'SYNTHETIC_REFRESH_OLD', 'SYNTHETIC_REFRESH_NEXT', 'SYNTHETIC_ROTATED_SESSION']);
});

test('four entry points, comments, subtitles and trusted references cross the isolated process boundary', deadline, async t => {
  const f = await hostFixture(t);
  const recommended = await f.call('bilibili_browse', { source: 'recommended' });
  assert.equal(recommended.result.status, 'ok');
  assert.equal(recommended.result.data.items[0].title, RAW_TITLE);
  assert.equal(recommended.result.data.untrusted, true);
  const following = await f.call('bilibili_browse', { source: 'following' });
  assert.equal(following.result.error.code, 'login_required', 'an unauthenticated following feed must not pretend to be empty');
  const search = await f.call('bilibili_search', { query: PRIVATE_QUERY });
  assert.equal(search.result.status, 'ok');
  const opened = await f.call('bilibili_open', { target: VIDEO_URL });
  assert.equal(opened.result.data.description, RAW_DESCRIPTION);
  const videoRef = opened.result.data.videoRef;
  const comments = await f.call('bilibili_comments', { videoRef });
  assert.equal(comments.result.data.items[0].text, RAW_COMMENT);
  assert.equal(comments.result.data.items[0].rpid, '90071992547409930');
  const subtitles = await f.call('bilibili_subtitles', { videoRef });
  assert.equal(subtitles.result.data.cues[0].text, RAW_SUBTITLE);
  const other = await f.app.sessions.create('Synthetic unrelated session');
  const wrong = await f.call('bilibili_comments', { videoRef, sessionId: f.sessionId }, other);
  assert.equal(wrong.result.error.code, 'reference_unavailable', 'a model supplied sessionId cannot override trusted ToolSession');
  const interaction = await f.call('bilibili_interact', { action: 'like', videoRef, operationId: 'synthetic-op' });
  assert.equal(interaction.result.error.code, 'interaction_disabled');
  assert.ok(!(await f.service('bilibili-test-fixture').stats()).calls.includes('interact'));
  await f.service('bilibili-test-fixture').advance(86400000);
  assert.equal((await f.call('bilibili_comments', { videoRef })).result.error.code, 'reference_unavailable');
  const error = await f.call('bilibili_search', { query: 'error' });
  assert.equal(error.result.error.code, 'network_error');
  assert.ok(!JSON.stringify(error).includes(ERROR_SECRET));
  const pluginData = await diskText(join(f.bilibili, 'data'));
  for (const marker of [RAW_TITLE, RAW_DESCRIPTION, RAW_COMMENT, RAW_SUBTITLE, PRIVATE_QUERY, videoRef]) assert.ok(!pluginData.includes(marker));
  assert.equal(f.requests.length, 0);
  await f.assertPrivate([videoRef, comments.result.data.items[0].commentRef]);
});

test('temporary platform content reaches only this model turn; ordinary final conversation survives', deadline, async t => {
  const f = await hostFixture(t);
  const initial: any = await (await f.request(prefix + '/state')).json();
  assert.equal((await f.request(prefix + '/login/import', { revision: initial.account.revision, cookie: SYNTHETIC_COOKIE })).status, 200);
  await f.plugin('conversation-fixture', `export function apply(ctx) {
    ctx.tools.register({name:'bilibili_fixture_echo',description:'Synthetic echo',danger:'safe',schema:{text:{type:'string'}},run:args=>args});
    ctx.provide('conversation-fixture',{run:input=>ctx.sessions.run(input),transient:input=>ctx.sessions.runTransient(input)});
  }`);
  await f.load('conversation-fixture');
  let round = 0;
  const visible = '已经找到视频。你还想继续看吗？SYNTHETIC_BILI_VISIBLE_REPLY';
  f.model(request => {
    round++;
    if (round === 1) return { text: '', toolCalls: [callSpec('bilibili_open', { target: VIDEO_ID }), callSpec('bilibili_notifications', { source: 'replies' })] };
    if (round === 2) {
      assert.ok(JSON.stringify(request.messages).includes(RAW_DESCRIPTION));
      assert.ok(JSON.stringify(request.messages).includes(RAW_NOTIFICATION_REPLY));
      const notificationRef = JSON.stringify(request.messages).match(/bili_notice_[0-9a-f-]+/)?.[0];
      assert.ok(notificationRef, 'the current synthetic model turn must receive the opaque notice reference');
      return { text: '', toolCalls: [callSpec('bilibili_replies', { notificationRef })] };
    }
    if (round === 3) {
      assert.ok(JSON.stringify(request.messages).includes(RAW_THREAD_ROOT));
      assert.ok(JSON.stringify(request.messages).includes(RAW_THREAD_REPLY));
      return { text: '', toolCalls: [callSpec('bilibili_fixture_echo', { text: RAW_DESCRIPTION + RAW_NOTIFICATION_REPLY + RAW_THREAD_REPLY })] };
    }
    return { text: visible, toolCalls: [] };
  });
  assert.equal(await f.service('conversation-fixture').run({ sessionId: f.sessionId, text: '请看这个视频', persona: 'a', permission: 'full' }), visible);
  assert.equal(round, 4);
  assert.equal((await f.app.memory.readSession(f.sessionId)).at(-1).text, visible);
  f.model(request => {
    const serialized = JSON.stringify(request.messages);
    assert.ok(serialized.includes(visible));
    for (const marker of [RAW_TITLE, RAW_DESCRIPTION, RAW_NOTIFICATION_REPLY, RAW_NOTIFICATION_LIKE, RAW_THREAD_ROOT, RAW_THREAD_REPLY, PRIVATE_QUERY]) assert.ok(!serialized.includes(marker));
    return { text: '继续看你选的视频。', toolCalls: [] };
  });
  await f.service('conversation-fixture').run({ sessionId: f.sessionId, text: '继续', persona: 'a', permission: 'full' });
  let technical = 0;
  f.model(() => ++technical === 1 ? { text: '', toolCalls: [callSpec('bilibili_search', { query: PRIVATE_QUERY })] }
    : { text: RAW_TITLE, toolCalls: [] });
  assert.equal(await f.service('conversation-fixture').transient({ sessionId: f.sessionId, text: 'Synthetic technical read', persona: 'a', permission: 'full' }), RAW_TITLE);
  await f.assertPrivate();
});

test('notifications are demand-driven logged-in reads with private source-bound cursors and no interaction or model calls', deadline, async t => {
  const f = await hostFixture(t);
  const stats = () => f.service('bilibili-test-fixture').stats();
  const notificationCalls = async () => (await stats()).calls.filter((name: string) => name.startsWith('notifications:')).length;
  const tool = f.app.tools.entries.get('bilibili_notifications');
  assert.equal(tool.danger, 'safe'); assert.equal(tool.transientResult, true);
  assert.equal((await stats()).calls.length, 0, 'loading must not poll notifications');
  for (const source of ['replies', 'likes']) {
    assert.equal((await f.call('bilibili_notifications', { source })).result.error.code, 'login_required');
  }
  assert.equal(await notificationCalls(), 0, 'anonymous reads must fail before invoking the platform adapter');
  const initial: any = await (await f.request(prefix + '/state')).json();
  const imported = await f.request(prefix + '/login/import', { revision: initial.account.revision, cookie: SYNTHETIC_COOKIE });
  assert.equal(imported.status, 200);
  const account: any = (await imported.json()).account;
  assert.equal(await notificationCalls(), 0, 'login must not start notification polling');
  const status = await f.service().status();
  assert.equal(Object.values(status.interactions).every(enabled => enabled === false), true);

  const replies = await f.call('bilibili_notifications', { source: 'replies' });
  assert.equal(replies.result.status, 'ok'); assert.equal(replies.result.data.untrusted, true);
  assert.equal(replies.result.data.items[0].text, RAW_NOTIFICATION_REPLY);
  assert.equal(Object.hasOwn(replies.result.data.items[0], 'commentRef'), false);
  const replyCursor = replies.result.data.cursor;
  assert.equal(typeof replyCursor, 'string'); assert.ok(replyCursor.length > 0);
  assert.ok(!JSON.stringify(replies.result).includes(PRIVATE_NOTIFICATION_CURSOR));
  const beforeInvalid = await notificationCalls();
  const other = await f.app.sessions.create('Synthetic other notifications session');
  assert.equal((await f.call('bilibili_notifications', { source: 'replies', cursor: replyCursor, sessionId: f.sessionId }, other)).result.error.code, 'reference_unavailable');
  assert.equal((await f.call('bilibili_notifications', { source: 'likes', cursor: replyCursor })).result.error.code, 'reference_unavailable');
  assert.equal(await notificationCalls(), beforeInvalid);
  const next = await f.call('bilibili_notifications', { source: 'replies', cursor: replyCursor });
  assert.equal(next.result.status, 'ok'); assert.equal(next.result.data.hasMore, false);
  const likes = await f.call('bilibili_notifications', { source: 'likes' });
  assert.equal(likes.result.status, 'ok'); assert.equal(likes.result.data.items[0].text, RAW_NOTIFICATION_LIKE);
  assert.equal(likes.result.data.items[0].likeCount, 2);
  const likeCursor = likes.result.data.cursor;
  await f.service('bilibili-test-fixture').advance(86400000);
  const beforeExpiry = await notificationCalls();
  assert.equal((await f.call('bilibili_notifications', { source: 'likes', cursor: likeCursor })).result.error.code, 'reference_unavailable');
  assert.equal(await notificationCalls(), beforeExpiry);

  const fresh = await f.call('bilibili_notifications', { source: 'replies' });
  const freshCursor = fresh.result.data.cursor;
  assert.equal((await f.request(prefix + '/login/import', { revision: account.revision, cookie: SYNTHETIC_COOKIE })).status, 200);
  const beforeAccountChange = await notificationCalls();
  assert.equal((await f.call('bilibili_notifications', { source: 'replies', cursor: freshCursor })).result.error.code, 'reference_unavailable');
  assert.equal(await notificationCalls(), beforeAccountChange);
  const calls = (await stats()).calls;
  assert.equal(calls.includes('interact'), false); assert.equal(calls.includes('beginLogin'), false);
  assert.equal(f.requests.length, 0, 'notification reads must not invoke a model');
  const pluginData = await diskText(join(f.bilibili, 'data'));
  for (const marker of [RAW_NOTIFICATION_REPLY, RAW_NOTIFICATION_LIKE, PRIVATE_NOTIFICATION_CURSOR, replyCursor, likeCursor, freshCursor]) assert.ok(!pluginData.includes(marker));
  await f.assertPrivate([replyCursor, likeCursor, freshCursor]);
});

test('synthetic cookie import enables following, redacts credentials and invalidates references on identity changes', deadline, async t => {
  const f = await hostFixture(t);
  const anonymous = await f.call('bilibili_open', { target: VIDEO_ID });
  const initial: any = await (await f.request(prefix + '/state')).json();
  assert.equal(initial.account.loggedIn, false);
  const imported = await f.request(prefix + '/login/import', { revision: initial.account.revision, cookie: SYNTHETIC_COOKIE });
  assert.equal(imported.status, 200);
  const receipt: any = await imported.json();
  assert.equal(receipt.account.loggedIn, true);
  assert.equal(receipt.account.mid, 4321);
  assert.ok(!JSON.stringify(receipt).includes('SYNTHETIC_BILI_SESSION_SECRET'));
  const stale = await f.call('bilibili_comments', { videoRef: anonymous.result.data.videoRef });
  assert.equal(stale.result.error.code, 'reference_unavailable');
  const following = await f.call('bilibili_browse', { source: 'following' });
  assert.equal(following.result.status, 'ok');
  assert.equal(following.result.data.items[0].title, RAW_TITLE);
  const videoRef = following.result.data.items[0].videoRef;
  const state: any = await (await f.request(prefix + '/state')).json();
  assert.equal(state.account.loggedIn, true);
  assert.equal(Object.hasOwn(state.account, 'cookie'), false);
  assert.equal((await f.request(prefix + '/login/logout', { revision: initial.account.revision })).status, 409);
  assert.equal((await f.request(prefix + '/login/logout', { revision: state.account.revision })).status, 200);
  assert.equal((await f.call('bilibili_comments', { videoRef })).result.error.code, 'reference_unavailable');
  assert.equal((await f.call('bilibili_browse', { source: 'following' })).result.error.code, 'login_required');
  const login = await f.request(prefix + '/login/start', {});
  assert.equal(login.status, 200);
  const qr: any = await login.json();
  assert.match(qr.qrDataUrl, /^data:image\/png;base64,/);
  assert.equal(Object.hasOwn(qr, 'key'), false);
  const poll: any = await (await f.request(prefix + '/login/poll', { id: qr.id })).json();
  assert.equal(poll.state, 'waiting');
  assert.ok(!JSON.stringify(poll).includes('synthetic-qr-key'));
  assert.equal(f.requests.length, 0);
  await f.assertPrivate([anonymous.result.data.videoRef, videoRef, 'synthetic-qr-key']);
});

test('verified notification conversations provide reply references without weakening the reply switch or host permissions', deadline, async t => {
  const f = await hostFixture(t), fixture = f.service('bilibili-test-fixture');
  const initial: any = await (await f.request(prefix + '/state')).json();
  assert.equal((await f.request(prefix + '/login/import', { revision: initial.account.revision, cookie: SYNTHETIC_COOKIE })).status, 200);
  const tool = f.app.tools.entries.get('bilibili_replies');
  assert.equal(tool.danger, 'safe'); assert.equal(tool.transientResult, true);
  const notices = await f.call('bilibili_notifications', { source: 'replies' });
  const notice = notices.result.data.items[0], notificationRef = notice.notificationRef;
  assert.equal(typeof notificationRef, 'string'); assert.equal(Object.hasOwn(notice, 'target'), false);
  assert.equal(Object.hasOwn(notice, 'commentRef'), false, 'a notification is not yet a verified comment');
  const first = await f.call('bilibili_replies', { notificationRef });
  assert.equal(first.result.status, 'ok');
  const data = first.result.data;
  assert.equal(data.untrusted, true); assert.equal(data.root.text, RAW_THREAD_ROOT); assert.equal(data.target.text, RAW_THREAD_REPLY);
  assert.equal(data.target.rpid, '90071992547409931'); assert.equal(data.target.root, data.root.rpid);
  assert.equal(data.target.commentRef, data.items[0].commentRef, 'the same verified target must reuse its reference within one response');
  assert.equal(data.contextComplete, false); assert.equal(data.targetOnPage, true); assert.equal(data.nextPage, 2);
  const second = await f.call('bilibili_replies', { notificationRef, page: data.nextPage });
  assert.equal(second.result.status, 'ok'); assert.equal(second.result.data.hasMore, false);
  assert.equal(second.result.data.contextComplete, false, 'reading the last page alone does not prove complete context');
  assert.equal(second.result.data.targetOnPage, false); assert.equal(second.result.data.target.rpid, data.target.rpid);
  const reopened = await f.call('bilibili_replies', { commentRef: data.target.commentRef });
  assert.equal(reopened.result.status, 'ok'); assert.equal(reopened.result.data.target.rpid, data.target.rpid);
  for (const args of [{}, { notificationRef, commentRef: data.target.commentRef }, { commentRef: data.video.videoRef }]) {
    assert.equal((await f.call('bilibili_replies', args)).result.error.code, 'invalid_input');
  }
  const ownText = 'SYNTHETIC_BILI_NOTIFICATION_REPLY_OUTGOING_DO_NOT_PERSIST';
  const args = { action: 'reply', commentRef: data.target.commentRef, operationId: 'synthetic-notification-reply', text: ownText };
  assert.equal((await f.call('bilibili_interact', args)).result.error.code, 'interaction_disabled');
  const settings: any = await (await f.request(prefix + '/config')).json();
  assert.equal((await f.request(prefix + '/config', { revision: settings.revision,
    config: { ...settings.config, interactions: { ...settings.config.interactions, reply: true } } })).status, 200);
  assert.equal((await f.app.tools.call('bilibili_interact', args, { id: f.sessionId, permission: 'ask' })).ok, false);
  assert.equal((await fixture.stats()).submissions.length, 0);
  const sent = await f.call('bilibili_interact', args);
  assert.equal(sent.result.data.state, 'confirmed');
  assert.deepEqual((await fixture.stats()).submissions, [{ action: 'reply', aid: 12345, mid: 9988,
    root: '90071992547409930', parent: '90071992547409931' }]);
  assert.equal((await f.call('bilibili_interact', args)).result.data.duplicate, true);
  assert.equal((await fixture.stats()).submissions.length, 1);
  assert.equal(f.requests.length, 0);
  const refs = [notificationRef, data.video.videoRef, data.root.commentRef, data.target.commentRef, ownText];
  const pluginData = await diskText(join(f.bilibili, 'data'));
  for (const marker of [RAW_THREAD_ROOT, RAW_THREAD_REPLY, ...refs]) assert.ok(!pluginData.includes(marker));
  await f.assertPrivate(refs);
});

test('notification conversations reject changed targets and never mint reply references for unverified or non-video notices', deadline, async t => {
  const f = await hostFixture(t), fixture = f.service('bilibili-test-fixture');
  const initial: any = await (await f.request(prefix + '/state')).json();
  assert.equal((await f.request(prefix + '/login/import', { revision: initial.account.revision, cookie: SYNTHETIC_COOKIE })).status, 200);
  const refs: string[] = [];
  for (const scenario of ['video-aid', 'comment-aid', 'comment-rpid', 'comment-root', 'comment-author',
    'thread-aid', 'thread-root', 'thread-root-author', 'thread-target-author', 'comment-missing']) {
    await fixture.configure(scenario);
    const notices = await f.call('bilibili_notifications', { source: 'replies' });
    const notificationRef = notices.result.data.items[0].notificationRef; refs.push(notificationRef);
    const result = await f.call('bilibili_replies', { notificationRef });
    assert.equal(result.result.status, 'error', scenario);
    assert.equal(result.result.error.code, scenario === 'comment-missing' ? 'reference_unavailable' : 'comment_mismatch', scenario);
    assert.ok(!JSON.stringify(result).includes('commentRef'), scenario + ' must fail before exposing any reply reference');
  }
  for (const scenario of ['notification-unknown', 'notification-unverified']) {
    await fixture.configure(scenario);
    const notices = await f.call('bilibili_notifications', { source: 'replies' });
    assert.equal(notices.result.status, 'ok');
    assert.equal(Object.hasOwn(notices.result.data.items[0], 'notificationRef'), false);
  }
  await fixture.configure('normal');
  const likes = await f.call('bilibili_notifications', { source: 'likes' });
  assert.equal(Object.hasOwn(likes.result.data.items[0], 'notificationRef'), false);
  assert.equal((await fixture.stats()).submissions.length, 0); assert.equal(f.requests.length, 0);
  await f.assertPrivate(refs);
});

test('notification references and in-flight conversation lookups stay bound to the trusted session and account generation', deadline, async t => {
  const f = await hostFixture(t), fixture = f.service('bilibili-test-fixture');
  const initial: any = await (await f.request(prefix + '/state')).json();
  assert.equal((await f.request(prefix + '/login/import', { revision: initial.account.revision, cookie: SYNTHETIC_COOKIE })).status, 200);
  const notice = async () => (await f.call('bilibili_notifications', { source: 'replies' })).result.data.items[0].notificationRef;
  const notificationRef = await notice(), other = await f.app.sessions.create('Synthetic unrelated conversation viewer');
  let before = (await fixture.stats()).calls.length;
  assert.equal((await f.call('bilibili_replies', { notificationRef, sessionId: f.sessionId }, other)).result.error.code, 'reference_unavailable');
  assert.equal((await fixture.stats()).calls.length, before);
  await fixture.advance(86400000);
  assert.equal((await f.call('bilibili_replies', { notificationRef })).result.error.code, 'reference_unavailable');
  const freshRef = await notice();
  await fixture.configure('comment-wait');
  const pending = f.call('bilibili_replies', { notificationRef: freshRef });
  await until(async () => (await fixture.stats()).waiting, 'the synthetic exact-comment lookup never started');
  before = (await fixture.stats()).calls.filter((name: string) => name === 'thread').length;
  const state: any = await (await f.request(prefix + '/state')).json();
  assert.equal((await f.request(prefix + '/login/import', { revision: state.account.revision, cookie: SYNTHETIC_COOKIE })).status, 200);
  await fixture.resume();
  const stopped = await pending;
  assert.equal(stopped.result.error.code, 'account_changed');
  assert.equal((await fixture.stats()).calls.filter((name: string) => name === 'thread').length, before,
    'an old-account exact comment response must not start the next request');
  assert.ok(!JSON.stringify(stopped).includes('commentRef'));
  assert.equal((await f.call('bilibili_replies', { notificationRef: freshRef })).result.error.code, 'reference_unavailable');
  assert.equal((await fixture.stats()).submissions.length, 0); assert.equal(f.requests.length, 0);
  await f.assertPrivate([notificationRef, freshRef]);
});

test('enabled interactions require full permission, deduplicate submissions and record one safe experience in the trusted session', deadline, async t => {
  const f = await hostFixture(t);
  const ownComment = 'SYNTHETIC_BILI_OWN_COMMENT_TEXT_DO_NOT_PERSIST';
  const initial: any = await (await f.request(prefix + '/state')).json();
  assert.equal((await f.request(prefix + '/login/import', { revision: initial.account.revision, cookie: SYNTHETIC_COOKIE })).status, 200);
  const opened = await f.call('bilibili_open', { target: VIDEO_ID });
  const videoRef = opened.result.data.videoRef;
  const other = await f.app.sessions.create('Synthetic unrelated interaction session');
  const args = { action: 'comment', videoRef, operationId: 'synthetic-comment-operation', text: ownComment, sessionId: other };
  const tool = f.app.tools.entries.get('bilibili_interact');
  assert.equal(tool.danger, 'full');
  assert.equal(tool.transientResult, true);
  const submitted = async () => (await f.service('bilibili-test-fixture').stats()).calls.filter((name: string) => name === 'interact').length;
  const experiences = async (id = f.sessionId) => (await f.app.memoryEngine.inspect(id)).items
    .filter((record: any) => record.source === 'surf/bilibili' && record.origin?.platform === 'bilibili');

  assert.equal((await f.call('bilibili_interact', args)).result.error.code, 'interaction_disabled');
  let settings: any = await (await f.request(prefix + '/config')).json();
  assert.equal((await f.request(prefix + '/config', { revision: settings.revision,
    config: { ...settings.config, interactions: { ...settings.config.interactions, comment: true, like: true } } })).status, 200);
  const enabled = await f.service().status();
  assert.equal(enabled.interactions.comment, true);
  assert.equal(enabled.interactions.like, true);
  assert.equal(enabled.interactions.follow, false, 'enabling one interaction cannot enable the others');
  const denied = await f.app.tools.call('bilibili_interact', args, { id: f.sessionId, permission: 'ask' });
  assert.equal(denied.ok, false, 'the host permission gate applies even when the plugin switch is enabled');
  assert.equal(await submitted(), 0);
  assert.equal((await experiences()).length, 0);

  settings = await (await f.request(prefix + '/config')).json();
  assert.equal((await f.request(prefix + '/config', { revision: settings.revision,
    config: { ...settings.config, interactions: { ...settings.config.interactions, like: false } } })).status, 200);
  const disabledLike = await f.call('bilibili_interact', { action: 'like', videoRef, operationId: 'synthetic-disabled-like' });
  assert.equal(disabledLike.result.error.code, 'interaction_disabled', 'full permission cannot bypass a disabled per-action switch');
  assert.equal(await submitted(), 0);

  const first = await f.call('bilibili_interact', args);
  assert.equal(first.result.status, 'ok');
  assert.equal(first.result.data.state, 'confirmed');
  assert.equal(first.result.data.experienceRecorded, true);
  assert.equal(await submitted(), 1);
  const saved = await experiences();
  assert.equal(saved.length, 1);
  const experience = saved[0];
  assert.equal(experience.kind, 'episode');
  assert.equal(experience.outcome, 'succeeded');
  assert.equal(experience.origin.plugin, 'surf/bilibili');
  assert.equal(experience.origin.action, 'comment');
  assert.equal(experience.text, '在 B 站提交评论并取得平台回执。此记录不确认公开可见或通知送达。');
  assert.deepEqual(first.result.data.comment, { visibility: 'unknown', checkedAnonymously: false, notification: 'unverified' });
  assert.match(first.result.data.notice, /仅表示平台已接收/);
  assert.equal((await experiences(other)).length, 0, 'model supplied sessionId cannot redirect the experience');

  for (const operationId of [args.operationId, 'synthetic-new-id-same-comment']) {
    const duplicate = await f.call('bilibili_interact', { ...args, operationId });
    assert.equal(duplicate.result.data.state, 'confirmed');
    assert.equal(duplicate.result.data.duplicate, true);
    assert.equal(await submitted(), 1, 'changing operationId must not repeat the same confirmed comment');
    assert.deepEqual((await experiences()).map((record: any) => record.id), [experience.id],
      'repairing the experience with the same event identity must be idempotent');
  }
  const conflict = await f.call('bilibili_interact', { ...args, text: ownComment + '_CHANGED' });
  assert.equal(conflict.result.error.code, 'invalid_input', 'a reused operationId cannot describe a different action');
  assert.equal(await submitted(), 1);

  await f.app.runtime.action('surf/bilibili', 'reload');
  const reopened = await f.call('bilibili_open', { target: VIDEO_ID });
  const afterReload = await f.call('bilibili_interact', { ...args, videoRef: reopened.result.data.videoRef });
  assert.equal(afterReload.result.data.duplicate, true);
  assert.equal(await submitted(), 0, 'a new plugin instance must use the durable receipt without resubmitting');
  assert.deepEqual((await experiences()).map((record: any) => record.id), [experience.id]);
  await f.app.runtime.events.drain();
  const rawHistory = await f.app.memory.readSession(f.sessionId);
  assert.ok(!JSON.stringify(rawHistory).includes(ownComment));
  assert.ok(!JSON.stringify(rawHistory).includes('SYNTHETIC_BILI_SESSION_SECRET'));
  const executionLogs = await diskText(join(f.run, 'logs/executions'));
  assert.ok(!executionLogs.includes(ownComment));
  assert.ok(!executionLogs.includes('SYNTHETIC_BILI_SESSION_SECRET'));
  assert.equal(f.requests.length, 0);
  await f.assertPrivate([ownComment, videoRef, reopened.result.data.videoRef, args.operationId, 'synthetic-new-id-same-comment']);
});

test('optional vision, no-audio default, native image blocks and recovery keep the same trusted session', deadline, async t => {
  const f = await hostFixture(t), childPid = f.app.runtime.records.get('surf/bilibili').execution.pid;
  const opened = await f.call('bilibili_open', { target: VIDEO_ID }), videoRef = opened.result.data.videoRef;
  await installVision(f);
  await until(() => f.names().includes('bilibili_watch'), 'vision binding did not register watch');
  const other = await f.app.sessions.create('Synthetic other viewer');
  const wrong = await f.call('bilibili_watch', { videoRef, sessionId: f.sessionId }, other);
  assert.equal(JSON.parse(wrong.result[0].text).error.code, 'reference_unavailable');
  assert.equal((await f.service('vision').stats()).offers, 0);
  const watched = await f.call('bilibili_watch', { videoRef });
  assert.equal(watched.ok, true);
  assert.equal(watched.result[1].type, 'image');
  assert.equal(watched.result[1].mimeType, 'image/jpeg');
  assert.equal(JSON.parse(watched.result[0].text).audio.status, 'not_requested');
  assert.ok(!JSON.stringify(watched).includes(PRIVATE_MEDIA_REF), 'the private reference cannot bypass the source audio switch');
  let stats = await f.service('vision').stats();
  assert.equal(stats.lastSession, f.sessionId);
  assert.equal(stats.prepares, 1);
  assert.equal(stats.understands, 0);
  assert.equal(f.requests.length, 0, 'media preparation must not start an unrelated conversation');
  const state: any = await (await f.request(prefix + '/config')).json();
  assert.equal((await f.request(prefix + '/config', { revision: state.revision, config: { ...state.config, audioEnabled: true } })).status, 200);
  const heard = await f.call('bilibili_watch', { videoRef, fromSeconds: 30, toSeconds: 60 });
  assert.ok(JSON.stringify(heard.result).includes(RAW_AUDIO));
  stats = await f.service('vision').stats();
  assert.equal(stats.understands, 1);
  assert.equal(stats.offers, 1, 'same media is reused only inside the current binding');
  await f.app.runtime.action('vision', 'stop');
  await until(() => !f.names().includes('bilibili_watch'), 'watch remained registered after vision stop');
  assert.equal(f.app.runtime.records.get('surf/bilibili').status, 'active');
  assert.equal((await f.call('bilibili_search', { query: PRIVATE_QUERY })).result.status, 'ok');
  await f.app.runtime.action('vision', 'start');
  await until(() => f.names().includes('bilibili_watch'), 'watch did not return after provider recovery');
  assert.equal((await f.service('vision').stats()).offers, 0, 'recovery must not replay old media offers');
  await f.call('bilibili_watch', { videoRef });
  assert.equal((await f.service('vision').stats()).offers, 1, 'the recovered binding cannot reuse the old provider reference');
  assert.equal(f.app.runtime.records.get('surf/bilibili').execution.pid, childPid);
  await f.assertPrivate([videoRef]);
});

for (const baseline of [CURRENT_HOST, HISTORY_HOST]) {
test('enabled history sync completes inside watch with permissions, frame evidence and compatible manual receipts on ' + baseline.slice(0, 7), deadline, async t => {
  const f = await hostFixture(t, baseline), fixture = f.service('bilibili-test-fixture'), refs: string[] = [];
  const initial: any = await (await f.request(prefix + '/state')).json();
  assert.equal((await f.request(prefix + '/login/import', { revision: initial.account.revision, cookie: SYNTHETIC_COOKIE })).status, 200);
  await installVision(f); await until(() => f.names().includes('bilibili_watch'), 'watch was not registered');
  const opened = await f.call('bilibili_open', { target: VIDEO_ID }), videoRef = opened.result.data.videoRef; refs.push(videoRef);
  const watch = async (fromSeconds = 0, toSeconds = 5, permission: 'full' | 'ask' = 'full') => {
    const result = await f.app.tools.call('bilibili_watch', { videoRef, fromSeconds, toSeconds }, { id: f.sessionId, permission });
    assert.equal(result.ok, true); const metadata = JSON.parse(result.result[0].text);
    if (metadata.watchRef) refs.push(metadata.watchRef);
    return { result, metadata };
  };
  assert.equal(f.app.tools.entries.get('bilibili_watch').danger, 'safe');
  const disabled = await watch();
  assert.equal(disabled.metadata.watchRef, undefined);
  assert.deepEqual(disabled.metadata.historySync, { state: 'skipped', reason: 'history_disabled' });
  assert.equal((await f.call('bilibili_mark_history', { watchRef: 'bili_watch_forged', operationId: 'synthetic-history' })).result.error.code, 'history_disabled');
  const setHistory = async (enabled: boolean) => {
    const settings: any = await (await f.request(prefix + '/config')).json();
    assert.equal((await f.request(prefix + '/config', { revision: settings.revision, config: { ...settings.config, historySyncEnabled: enabled } })).status, 200);
  };
  await setHistory(true);
  const status = await f.service().status(); assert.equal(status.historySyncEnabled, true); assert.equal(status.audioEnabled, false);
  assert.equal(Object.values(status.interactions).every(value => value === false), true);
  await f.call('bilibili_subtitles', { videoRef });
  const restricted = await watch(0, 5, 'ask');
  assert.equal(restricted.result.result[1].type, 'image', 'safe viewing is still available without write permission');
  assert.deepEqual(restricted.metadata.historySync, { state: 'skipped', reason: 'permission_required' });
  assert.equal((await fixture.stats()).calls.some((name: string) => name.startsWith('history:')), false,
    'settings, subtitles and restricted viewing cannot read or submit platform history');
  const watched = await watch(); assert.equal(watched.result.result[1].type, 'image');
  assert.match(watched.metadata.watchRef, /^bili_watch_/);
  assert.equal(watched.metadata.images[0].frames[0].atSeconds, 1.25);
  assert.equal(watched.metadata.historySync.state, 'verified');
  assert.equal(watched.metadata.historySync.positionSeconds, 1, 'the requested end 5 seconds is not watched progress');
  assert.equal(watched.metadata.historySync.experienceRecorded, true);
  assert.deepEqual((await fixture.stats()).historyPosts, [{ aid: 12345, cid: 67890, positionSeconds: 1 }]);
  await f.app.runtime.events.drain();
  const recorded = f.events.filter((event: any) => event.name === 'bilibili_watch').at(-1);
  assert.deepEqual(recorded.result.historySync, watched.metadata.historySync, 'the projected tool receipt retains the synchronization outcome');
  const experiences = async () => (await f.app.memoryEngine.inspect(f.sessionId)).items.filter((record: any) => record.origin?.action === 'history');
  const saved = await experiences(); assert.equal(saved.length, 1);
  assert.equal(saved[0].text, '在 B 站同步了一次视频采样位置，历史回读已确认。');
  const repeated = await watch();
  assert.equal(repeated.metadata.historySync.duplicate, true);
  assert.equal((await fixture.stats()).historyPosts.length, 1); assert.equal((await experiences()).length, 1);
  const args = { watchRef: watched.metadata.watchRef, operationId: 'synthetic-history' };
  assert.equal((await f.app.tools.call('bilibili_mark_history', args, { id: f.sessionId, permission: 'ask' })).ok, false);
  const other = await f.app.sessions.create('Synthetic other history viewer');
  assert.equal((await f.call('bilibili_mark_history', args, other)).result.error.code, 'reference_unavailable');
  const marked = await f.call('bilibili_mark_history', args);
  assert.equal(marked.result.data.state, 'verified'); assert.equal(marked.result.data.duplicate, true);
  assert.equal((await fixture.stats()).historyPosts.length, 1, 'the compatible manual tool cannot repeat an automatic write');
  const later = await watch(5, 10);
  assert.equal(later.metadata.historySync.positionSeconds, 6);
  assert.equal((await fixture.stats()).historyPosts.length, 2);
  await setHistory(false); await setHistory(true);
  assert.equal((await f.call('bilibili_mark_history', { watchRef: later.metadata.watchRef, operationId: 'after-toggle' })).result.error.code, 'reference_unavailable');
  await f.service('vision').configure('empty');
  const empty = await watch(5, 10);
  assert.equal(empty.metadata.watchRef, undefined, 'metadata without real image blocks cannot issue proof');
  assert.deepEqual(empty.metadata.historySync, { state: 'skipped', reason: 'sampling_unavailable' });
  assert.equal((await fixture.stats()).historyPosts.length, 2);
  assert.equal((await f.service('vision').stats()).understands, 0);
  assert.equal(f.requests.length, 0, 'history synchronization must not invoke a model');
  const pluginData = await diskText(join(f.bilibili, 'data'));
  for (const marker of [...refs, RAW_TITLE, PRIVATE_MEDIA_REF, 'synthetic-history']) assert.ok(!pluginData.includes(marker));
  await f.assertPrivate(refs);
});

test('automatic history outcomes retain frames and survive reload without repeated writes or extra tools on ' + baseline.slice(0, 7), deadline, async t => {
  for (const scenario of ['history-readback-fail', 'history-uncertain', 'history-rejected']) {
    const f = await hostFixture(t, baseline), fixture = f.service('bilibili-test-fixture');
    const initial: any = await (await f.request(prefix + '/state')).json();
    assert.equal((await f.request(prefix + '/login/import', { revision: initial.account.revision, cookie: SYNTHETIC_COOKIE })).status, 200);
    const config: any = await (await f.request(prefix + '/config')).json();
    assert.equal((await f.request(prefix + '/config', { revision: config.revision, config: { ...config.config, historySyncEnabled: true } })).status, 200);
    await installVision(f); await until(() => f.names().includes('bilibili_watch'), 'watch was not registered');
    const watch = async () => {
      const videoRef = (await f.call('bilibili_open', { target: VIDEO_ID })).result.data.videoRef;
      const output = await f.call('bilibili_watch', { videoRef, fromSeconds: 0, toSeconds: 5 });
      assert.equal(output.ok, true); assert.equal(output.result[1].type, 'image', 'history failures cannot discard prepared images');
      return JSON.parse(output.result[0].text);
    };
    await fixture.configure(scenario);
    const expected = scenario === 'history-uncertain' ? 'uncertain' : scenario === 'history-rejected' ? 'rejected' : 'accepted';
    const first = await watch(); assert.equal(first.historySync.state, expected);
    const second = await watch(); assert.equal(second.historySync.state, expected); assert.equal(second.historySync.duplicate, true);
    assert.equal((await fixture.stats()).historyPosts.length, 1);
    const episodes = (await f.app.memoryEngine.inspect(f.sessionId)).items.filter((record: any) => record.origin?.action === 'history');
    assert.equal(episodes.length, 0, 'acceptance without matching history must not be remembered as verified');
    await f.app.runtime.action('surf/bilibili', 'reload');
    await until(() => f.names().includes('bilibili_watch'), 'watch did not recover after child reload');
    const after = await watch();
    assert.equal(after.historySync.state, expected); assert.equal(after.historySync.duplicate, true);
    assert.equal((await f.service('bilibili-test-fixture').stats()).historyPosts.length, 0);
    await f.app.runtime.events.drain();
    assert.equal(f.events.some((event: any) => event.name === 'bilibili_mark_history'), false,
      'the whole flow completes without a second tool invocation');
    assert.equal(f.requests.length, 0); await f.assertPrivate([first.watchRef, second.watchRef, after.watchRef]);
  }
});
}

test('parent stop cancels in-flight work; child independently stops and never replays on recovery', deadline, async t => {
  const f = await hostFixture(t), childPid = f.app.runtime.records.get('surf/bilibili').execution.pid;
  const opened = await f.call('bilibili_open', { target: VIDEO_ID }), videoRef = opened.result.data.videoRef;
  const waiting = f.call('bilibili_search', { query: 'wait' }).then((result: any) => ({ result }), (error: unknown) => ({ error }));
  await until(async () => (await f.service('bilibili-test-fixture').stats()).waiting, 'synthetic request never started');
  const started = Date.now();
  await f.app.runtime.action('surf', 'stop');
  const outcome = await waiting;
  assert.ok(Date.now() - started < 6000);
  assert.notEqual(f.app.runtime.records.get('surf/bilibili').status, 'active');
  assert.equal(f.names().some(name => name.startsWith('bilibili_')), false);
  if ('result' in outcome && outcome.result.ok) assert.notEqual(outcome.result.result.status, 'ok');
  await f.app.runtime.action('surf', 'start');
  assert.equal(f.app.runtime.records.get('surf/bilibili').status, 'active');
  assert.notEqual(f.app.runtime.records.get('surf/bilibili').execution.pid, childPid);
  assert.equal((await f.service('bilibili-test-fixture').stats()).calls.length, 0);
  assert.equal((await f.call('bilibili_comments', { videoRef })).result.error.code, 'reference_unavailable');
  await f.app.runtime.action('surf/bilibili', 'stop');
  assert.equal(f.app.runtime.records.get('surf').status, 'active');
  await f.app.runtime.action('surf', 'reload');
  assert.equal(f.app.runtime.records.get('surf/bilibili').status, 'stopped', 'saved child opt-out survives parent reload');
  await f.assertPrivate([videoRef]);
});
