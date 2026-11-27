# 新预约邮件通知

家长成功提交预约后，数据库为这条预约建立一条通知任务。Supabase Edge Function 通过 QQ 邮箱 SMTP 将学生资料、全部预约日期与时段、联系方式、地点、预期价格及后台入口发送给老师。网页不接触发信凭证，家长关闭页面也不影响发送。

## 安装

1. 已有站点保留现有 `supabase-schema.sql`。新项目先执行该文件。
2. 执行 `supabase/migrations/20261127021029_add_booking_email_notifications.sql`。这是增量迁移，不修改原有预约流程，也不会补发历史预约。
3. 部署 `supabase/functions/booking-email`。入口 `index.ts`，依赖固定为 `nodemailer@10.6.1`。函数自身核对私有的每次投递令牌，因此 `verify_jwt = false`；不能删除函数内部的任务认证。
4. 在 QQ 邮箱设置中开通 SMTP 服务，生成授权码。在 Supabase **Edge Functions → Secrets** 添加 `QQ_SMTP_AUTH_CODE`，值为授权码。
5. 在 SQL Editor 配置收件人和发件账号，并启用：

```sql
update private.booking_email_settings
set recipient = 'your-address@qq.com',
    smtp_user = 'your-address@qq.com',
    admin_url = 'https://your-account.github.io/he-tutor-site/admin.html',
    function_url = 'https://your-project.supabase.co/functions/v1/booking-email',
    enabled = true
where singleton;
```

QQ 连接固定使用 `smtp.qq.com:465` 和 TLS。SMTP 授权码仅存储在 Edge Function Secrets，不放进 `js/config.js`、仓库、SQL 或网页。

## 发送与重试

- 预约与通知任务在同一事务中写入；预约失败时任务一起回滚。
- `pg_net` 在事务提交后调用发送函数，因此函数能够读到完整的多日期时间片。
- 网络通知失败不影响已提交的预约。Cron 每分钟扫描需要发送的任务；SMTP 失败按 1、2、4、8 分钟间隔重试，最多发送尝试 5 次。
- 每次投递使用随机令牌；领取任务时加锁，并建立 90 秒租约，避免两个工作进程同时处理。完成时校验租约，旧工作进程不能覆盖新结果。
- 邮件内容在首次领取时固定；普通重试使用相同 Message-ID。SMTP 断线时无法保证服务器是否已经接收邮件，极少数情况下可能重复投递。
- 日志仅写入任务 ID 和错误类别，不写授权码、联系方式或邮件正文。
- `private` 表不向网页开放，两个工作进程 RPC 仅授权 `service_role` 执行。查询码接口继续保持原有返回范围。

在 SQL Editor 查看通知状态：

```sql
select id, request_id, kind, status, attempts, last_error, created_at, sent_at
from private.booking_email_notifications
order by created_at desc;
```

暂停发送时设置 `private.booking_email_settings.enabled = false`，预约仍然照常写入，通知保留在队列中。修复凭证后可手动将失败任务设为 `pending`，将 `attempts` 设为 0、`next_attempt_at` 设为 `now()` 再重试；请先检查已发送记录，避免重复补发。

## 验证

- `tests/booking-email.test.mjs` 提供邮件内容、输入转义、任务认证、配置缺失、重复任务、SMTP 失败及完成失败的测试。使用支持 `import.meta.main` 的 Node.js 运行 `node tests/booking-email.test.mjs`，或导入后调用 `runNotificationTests()`。
- `supabase/tests/booking_email_notifications.sql` 验证真实预约事务、回滚、权限、租约、重试和发送上限，最后执行 `ROLLBACK`，不会保留测试预约或发送 HTTP。
- 正式接通后以独立 `kind = 'test'` 任务发送测试邮件；测试任务不创建预约、不占用时间。
