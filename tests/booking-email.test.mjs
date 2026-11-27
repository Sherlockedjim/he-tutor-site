import assert from 'node:assert/strict';
import { buildBookingMail, createNotificationHandler, createRpcClient } from '../supabase/functions/booking-email/notification.mjs';

const id = '11111111-1111-4111-8111-111111111111';
const lease = '22222222-2222-4222-8222-222222222222';
const token = 'a'.repeat(64);
const fixture = () => ({ authorized: true, notification_id: id, lease_token: lease, payload: {
  recipient: 'owner@example.com', smtp_user: 'owner@example.com', admin_url: 'https://example.com/admin.html',
  student_name: '测试学生', gender: '男', grade: '初二', subject: '数学', contact: '测试联系方式',
  current_score: '100/150', target_score: '130/150', location_mode: 'offline', district: '海珠区',
  venue_type: '其他地点', address: '测试地址', expected_price: '200 元/小时', notes: '第一行\n第二行',
  lookup_code: '01234567', created_at: '2026-11-27T02:00:00Z',
  sessions: [{ slot_date: '2026-11-28', start_time: '09:00', end_time: '11:00', hours: 2 }, { slot_date: '2026-11-29', start_time: '14:00', end_time: '17:00', hours: 3 }],
} });
const request = extra => new Request('https://example.com/booking-email', { method: 'POST', body: JSON.stringify({ notification_id: id, delivery_token: token, ...extra }) });
function harness({ claim = fixture(), secret = 'test-only-authorization-code', sendError, completionError, complete = true } = {}) {
  const calls = [], sent = [], logs = [];
  const handler = createNotificationHandler({
    getAuthorizationCode: () => secret,
    rpc: async (name, args) => {
      calls.push({ name, args });
      if (name === 'claim_booking_email') return claim;
      if (completionError) throw new Error('private SMTP or database detail');
      return complete;
    },
    sendMail: async (mail, code) => { sent.push({ mail, code }); if (sendError) throw sendError; },
    log: event => logs.push(event),
  });
  return { handler, calls, sent, logs };
}

const cases = [
  ['includes every selected date, contact and the authenticated admin link', async () => {
    const mail = buildBookingMail(fixture());
    assert.match(mail.text, /2026-11-28 09:00–11:00/);
    assert.match(mail.text, /2026-11-29 14:00–17:00/);
    assert.match(mail.text, /测试联系方式/);
    assert.match(mail.text, /01234567/);
    assert.match(mail.text, /2026\/11\/27 10:00:00|2026-11-27 10:00:00/);
    assert.match(mail.html, /https:\/\/example.com\/admin.html/);
    assert.equal(mail.to, 'owner@example.com');
  }],
  ['escapes parent-provided HTML and removes subject header newlines', async () => {
    const job = fixture(); job.payload.notes = '<script>alert(1)</script>\n<img src=x>'; job.payload.student_name = '学生\r\nBcc: victim@example.com';
    const mail = buildBookingMail(job);
    assert.ok(!mail.html.includes('<script>'));
    assert.match(mail.html, /&lt;script&gt;/);
    assert.ok(!mail.subject.includes('\r') && !mail.subject.includes('\n'));
    assert.match(mail.html, /<br>&lt;img/);
  }],
  ['rejects unsafe links, empty sessions and recipient injection', async () => {
    for (const change of [{ admin_url: 'javascript:alert(1)' }, { sessions: [] }, { recipient: 'owner@example.com\r\nBcc: other@example.com' }]) {
      const job = fixture(); Object.assign(job.payload, change); assert.throws(() => buildBookingMail(job));
    }
  }],
  ['marks test messages without claiming a real booking', async () => {
    const job = fixture(); job.payload.is_test = true;
    const mail = buildBookingMail(job); assert.match(mail.subject, /测试/); assert.match(mail.text, /没有创建或占用/);
    assert.equal(mail.messageId, buildBookingMail(job).messageId);
  }],
  ['rejects GET, malformed JSON and missing tokens without touching the database', async () => {
    const h = harness();
    assert.equal((await h.handler(new Request('https://example.com'))).status, 405);
    assert.equal((await h.handler(new Request('https://example.com', { method: 'POST', body: '{' }))).status, 400);
    assert.equal((await h.handler(new Request('https://example.com', { method: 'POST', body: '{}' }))).status, 401);
    assert.equal(h.calls.length, 0); assert.equal(h.sent.length, 0);
  }],
  ['denies an invented token even when its format is valid', async () => {
    const h = harness({ claim: { authorized: false } }); assert.equal((await h.handler(request())).status, 401); assert.equal(h.sent.length, 0);
  }],
  ['does not consume a delivery attempt while the SMTP secret is missing', async () => {
    const h = harness({ secret: '', claim: { authorized: true, configuration_required: true } });
    assert.equal((await h.handler(request())).status, 503); assert.equal(h.calls[0].args.p_ready, false);
    assert.equal(h.calls.length, 1); assert.equal(h.sent.length, 0);
  }],
  ['skips already sent, disabled or concurrently leased jobs', async () => {
    const h = harness({ claim: { authorized: true, skipped: true } });
    assert.equal((await h.handler(request())).status, 200); assert.equal(h.sent.length, 0); assert.equal(h.calls.length, 1);
  }],
  ['sends only the database payload and acknowledges the matching lease', async () => {
    const h = harness(); const response = await h.handler(request({ recipient: 'attacker@example.com', payload: { contact: 'forged' } }));
    assert.equal(response.status, 200); assert.equal(h.sent.length, 1); assert.equal(h.sent[0].mail.to, 'owner@example.com');
    assert.match(h.sent[0].mail.text, /测试联系方式/);
    assert.equal(h.calls[1].name, 'finish_booking_email'); assert.equal(h.calls[1].args.p_lease_token, lease);
    assert.equal(h.calls[1].args.p_error_code, null);
  }],
  ['records SMTP failure categories without logging credentials or contacts', async () => {
    for (const [code, expected] of [['EAUTH', 'smtp_auth_failed'], ['ETIMEDOUT', 'smtp_connection_failed'], ['EREJECTED', 'smtp_send_failed']]) {
      const h = harness({ sendError: Object.assign(new Error('secret and contact detail'), { code }) });
      assert.equal((await h.handler(request())).status, 502); assert.equal(h.calls[1].args.p_error_code, expected);
      assert.ok(!JSON.stringify(h.logs).includes('secret and contact detail')); assert.equal(h.calls[1].args.p_message_id, null);
    }
  }],
  ['does not send malformed database payloads', async () => {
    const job = fixture(); job.payload.sessions = [];
    const h = harness({ claim: job }); assert.equal((await h.handler(request())).status, 502);
    assert.equal(h.sent.length, 0); assert.equal(h.calls[1].args.p_error_code, 'booking_payload_invalid');
  }],
  ['does not send twice within an invocation when completion fails', async () => {
    for (const options of [{ completionError: true }, { complete: false }]) {
      const h = harness(options); assert.equal((await h.handler(request())).status, 503);
      assert.equal(h.sent.length, 1); assert.equal(h.calls.length, 2); assert.equal(h.logs[0].code, 'completion_failed');
    }
  }],
  ['uses server credentials only in database requests and supports modern secret keys', async () => {
    for (const key of ['eyJ.test.legacy', 'sb_secret_test']) {
      let captured;
      const rpc = createRpcClient({ url: 'https://example.com/', key, fetchImpl: async (url, options) => { captured = { url, options }; return Response.json({ ok: true }); } });
      assert.equal((await rpc('claim_booking_email', { p_ready: true })).ok, true);
      assert.equal(captured.options.headers.apikey, key);
      assert.equal(captured.options.headers.Authorization, key.startsWith('eyJ') ? `Bearer ${key}` : undefined);
      assert.equal(captured.url, 'https://example.com/rest/v1/rpc/claim_booking_email');
    }
  }],
];

export async function runNotificationTests() {
  const passed = [];
  for (const [name, run] of cases) { await run(); passed.push(name); }
  return { passed: passed.length, cases: passed };
}
if (import.meta.main) console.log(JSON.stringify(await runNotificationTests(), null, 2));
