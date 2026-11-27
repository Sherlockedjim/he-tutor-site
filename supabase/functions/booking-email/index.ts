import nodemailer from 'npm:nodemailer@10.6.1';
import { createNotificationHandler, createRpcClient } from './notification.mjs';

const rpc = createRpcClient({
  url: Deno.env.get('SUPABASE_URL'),
  key: Deno.env.get('SUPABASE_SERVICE_ROLE_KEY'),
});

Deno.serve(createNotificationHandler({
  rpc,
  getAuthorizationCode: () => Deno.env.get('QQ_SMTP_AUTH_CODE'),
  log: event => console.error(JSON.stringify(event)),
  sendMail: async (mail, authorizationCode) => {
    const transport = nodemailer.createTransport({
      host: 'smtp.qq.com', port: 465, secure: true,
      auth: { user: mail.from.address, pass: authorizationCode },
      tls: { minVersion: 'TLSv1.2', servername: 'smtp.qq.com' },
      connectionTimeout: 10000, greetingTimeout: 10000, socketTimeout: 20000,
      logger: false, debug: false, disableFileAccess: true, disableUrlAccess: true,
    });
    try {
      const result = await transport.sendMail(mail);
      if (!result.accepted?.some((address: unknown) => String(address).toLowerCase() === mail.to.toLowerCase())) {
        throw new Error('recipient_not_accepted');
      }
    } finally { transport.close(); }
  },
}));
