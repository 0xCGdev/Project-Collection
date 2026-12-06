TIMELESS JODOH - MIDTRANS SANDBOX + E-TICKET

1. Extract project.
2. Open terminal in project root.
3. Run: npm install
4. Create .env by copying .env.example.
5. Add Midtrans Sandbox Server Key and Client Key.
6. To enable email delivery, add a Resend API key and a verified sender address:
   RESEND_API_KEY=re_...
   EMAIL_FROM=Timeless Jodoh <tiket@your-verified-domain.com>
7. To enable WhatsApp delivery, configure Meta WhatsApp Cloud API:
   WHATSAPP_ACCESS_TOKEN=...
   WHATSAPP_PHONE_NUMBER_ID=...
   WHATSAPP_TEMPLATE_NAME=...
   WHATSAPP_TEMPLATE_LANGUAGE=id
   The approved WhatsApp template must have an IMAGE header and three body variables:
   {{1}} customer name, {{2}} ticket code, {{3}} event session.
   The WhatsApp Business account, phone number, recipient permissions and template approval
   must be completed in Meta. WhatsApp sends one QR image message per ticket.
8. Run: npm start
9. Open: http://localhost:3000

PAYMENT AND TICKET RULES

- The order reference is created before payment because Midtrans needs an order_id.
- The order reference is not an admission ticket.
- Ticket codes and QR Codes are generated only after the backend verifies a successful
  Midtrans payment status (settlement, or accepted capture).
- The browser does not decide that a payment succeeded. The server checks transaction
  status directly with Midtrans when the order status endpoint is polled, and also accepts
  Midtrans notifications.
- For a local Sandbox test, the browser polling can verify payment even when localhost
  cannot receive external webhook calls. For a hosted environment, configure the Midtrans
  Payment Notification URL to https://YOUR-DOMAIN/api/midtrans-notification.
- Email is sent through Resend. A verified sender/domain is required.
- WhatsApp is sent through Meta WhatsApp Cloud API using an approved template with image
  header. The QR image is uploaded to WhatsApp and then sent as the template header image.
- If delivery credentials are not configured, tickets still appear on the paid order page,
  and delivery status remains pending.

IMPORTANT

This project stores orders in a local JSON file for development only. It is not suitable
for concurrent production traffic or long-term ticket records. Before a public event,
move storage to a persistent database, add single-use check-in validation, admin tools,
rate limiting, backups, and test email/WhatsApp delivery end to end.


DEBUG UPDATE

The latest server/server.js queries the Sandbox Get Status API directly using the
configured Server Key. It also returns transactionStatus, Midtrans status message/code,
and transaction ID from /api/orders/:orderId to make status mismatches diagnosable.
Restart the Node server after replacing server/server.js.
