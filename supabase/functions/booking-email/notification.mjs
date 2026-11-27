const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const TOKEN = /^[0-9a-f]{64}$/;
const EMAIL = /^[^\s<>@\r\n]+@[^\s<>@\r\n]+\.[^\s<>@\r\n]+$/;
const escapeHtml = value => String(value ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const valueText = value => String(value ?? '').trim() || '未填写';
const json = (body, status = 200) => Response.json(body, { status, headers: { 'Cache-Control': 'no-store' } });

/** The payload is frozen by the database on the first delivery attempt. */
export function buildBookingMail(job) {
  const p = job.payload;
  if (!UUID.test(job.notification_id) || !p || !EMAIL.test(p.recipient) || !EMAIL.test(p.smtp_user)) throw new Error('invalid_payload');
  const adminUrl = new URL(p.admin_url);
  if (adminUrl.protocol !== 'https:' || !Array.isArray(p.sessions) || !p.sessions.length) throw new Error('invalid_payload');
  const sessions = p.sessions.map(s => {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(s.slot_date) || !/^\d{2}:\d{2}$/.test(s.start_time) || !/^\d{2}:\d{2}$/.test(s.end_time) || ![2, 3].includes(s.hours)) throw new Error('invalid_payload');
    return `${s.slot_date} ${s.start_time}–${s.end_time}（${s.hours} 小时，北京时间）`;
  });
  const created = new Date(p.created_at);
  if (Number.isNaN(created.getTime()) || !/^\d{8}$/.test(p.lookup_code)) throw new Error('invalid_payload');
  const submitted = new Intl.DateTimeFormat('zh-CN', { timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false }).format(created);
  const location = p.location_mode === 'online' ? '线上课程' : ['线下课程', p.district, p.venue_type, p.address].filter(Boolean).join(' · ');
  const rows = [
    ['学生姓名', p.student_name], ['性别', p.gender], ['年级', p.grade], ['科目', p.subject],
    ['预约时间', sessions.join('\n')], ['联系方式', p.contact], ['上课地点', location],
    ['当前成绩', p.current_score], ['目标成绩', p.target_score], ['预期价格', p.expected_price],
    ['学习问题与备注', p.notes], ['查询码', p.lookup_code], ['提交时间', `${submitted}（北京时间）`]
  ];
  const title = p.is_test ? '预约邮件通知测试' : '收到一条新预约，请审核';
  const student = String(p.student_name ?? '').replace(/[\r\n\u2028\u2029]/g, ' ').slice(0, 60);
  const subject = p.is_test ? '【何老师家教】预约邮件通知测试' : `【新预约】${student} · ${String(p.grade ?? '').replace(/[\r\n]/g, ' ').slice(0, 20)} · ${String(p.subject ?? '').replace(/[\r\n]/g, ' ').slice(0, 20)}`;
  const intro = p.is_test ? '这是一封功能测试邮件，没有创建或占用任何预约时间。' : '家长已成功提交预约，所选时间目前处于审核中。请进入后台确认或拒绝。';
  const text = `${title}\n\n${intro}\n\n${rows.map(([k, v]) => `${k}：${valueText(v)}`).join('\n')}\n\n打开预约后台：${adminUrl.href}\n\n本邮件包含预约资料，请妥善保管。`;
  const html = `<!doctype html><html lang="zh-CN"><meta charset="utf-8"><body style="margin:0;background:#f2f7fc;font-family:Arial,'Microsoft YaHei',sans-serif;color:#173f69"><div style="max-width:660px;margin:24px auto;padding:28px;background:white;border-radius:16px"><p style="color:#60768f">何老师 · 家教预约</p><h1 style="font-size:24px">${escapeHtml(title)}</h1><p style="line-height:1.7">${escapeHtml(intro)}</p><table style="width:100%;border-collapse:collapse;font-size:15px">${rows.map(([k, v]) => `<tr><th style="width:100px;text-align:left;vertical-align:top;padding:12px 8px;border-bottom:1px solid #e4edf5;color:#60768f">${escapeHtml(k)}</th><td style="padding:12px 8px;border-bottom:1px solid #e4edf5;word-break:break-word">${escapeHtml(valueText(v)).replace(/\r?\n/g, '<br>')}</td></tr>`).join('')}</table><p style="margin:28px 0"><a href="${escapeHtml(adminUrl.href)}" style="display:inline-block;padding:13px 22px;border-radius:8px;background:#123f6c;color:white;text-decoration:none">打开预约后台</a></p><p style="font-size:12px;color:#60768f">本邮件包含预约资料，请妥善保管。</p></div></body></html>`;
  return { from: { name: '何老师预约通知', address: p.smtp_user }, to: p.recipient, subject, text, html, messageId: `<he-tutor-booking-${job.notification_id}@${p.smtp_user.split('@')[1]}>`, disableFileAccess: true, disableUrlAccess: true };
}

/** @param {{url?: string, key?: string, fetchImpl?: typeof fetch}} options */
export function createRpcClient({ url, key, fetchImpl = fetch }) {
  return async (name, parameters) => {
    if (!url || !key) throw new Error('database_not_configured');
    const headers = { apikey: key, 'Content-Type': 'application/json' };
    if (key.startsWith('eyJ')) headers.Authorization = `Bearer ${key}`;
    const response = await fetchImpl(`${url.replace(/\/$/, '')}/rest/v1/rpc/${name}`, { method: 'POST', headers, body: JSON.stringify(parameters), signal: AbortSignal.timeout(10000) });
    if (!response.ok) throw new Error('database_call_failed');
    return response.json();
  };
}

export function smtpErrorCode(error) {
  if (error?.code === 'EAUTH') return 'smtp_auth_failed';
  if (['ECONNECTION', 'ETIMEDOUT', 'ESOCKET', 'EDNS'].includes(error?.code)) return 'smtp_connection_failed';
  return 'smtp_send_failed';
}

/**
 * No browser endpoint can choose a recipient or provide a booking payload.
 * @param {{rpc: (name: string, parameters: Record<string, unknown>) => Promise<any>, getAuthorizationCode: () => string | undefined, sendMail: (mail: ReturnType<typeof buildBookingMail>, code: string) => Promise<void>, log?: (event: {notification_id: string, code: string}) => void}} options
 */
export function createNotificationHandler({ rpc, getAuthorizationCode, sendMail, log = () => {} }) {
  return async request => {
    if (request.method !== 'POST') return json({ error: 'method_not_allowed' }, 405);
    let body;
    try {
      const raw = await request.text();
      if (raw.length > 4096) return json({ error: 'payload_too_large' }, 413);
      body = JSON.parse(raw);
    } catch { return json({ error: 'invalid_json' }, 400); }
    if (!body || !UUID.test(body.notification_id) || !TOKEN.test(body.delivery_token)) return json({ error: 'unauthorized' }, 401);
    const authorizationCode = getAuthorizationCode()?.trim();
    let job;
    try {
      job = await rpc('claim_booking_email', { p_notification_id: body.notification_id, p_delivery_token: body.delivery_token, p_ready: Boolean(authorizationCode) });
    } catch { return json({ error: 'database_unavailable' }, 503); }
    if (!job?.authorized) return json({ error: 'unauthorized' }, 401);
    if (job.configuration_required) return json({ error: 'smtp_not_configured' }, 503);
    if (job.skipped) return json({ processed: false });

    let mail;
    let errorCode = null;
    try { mail = buildBookingMail(job); } catch { errorCode = 'booking_payload_invalid'; }
    if (!errorCode) {
      try { await sendMail(mail, authorizationCode); } catch (error) { errorCode = smtpErrorCode(error); }
    }
    try {
      const completed = await rpc('finish_booking_email', { p_notification_id: job.notification_id, p_lease_token: job.lease_token, p_error_code: errorCode, p_message_id: errorCode ? null : mail.messageId });
      if (!completed) throw new Error('lease_expired');
    } catch {
      log({ notification_id: body.notification_id, code: 'completion_failed' });
      return json({ error: 'completion_failed' }, 503);
    }
    if (errorCode) {
      log({ notification_id: body.notification_id, code: errorCode });
      return json({ error: errorCode }, 502);
    }
    return json({ processed: true, notification_id: job.notification_id });
  };
}
