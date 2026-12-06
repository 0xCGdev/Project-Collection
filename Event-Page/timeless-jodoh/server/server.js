require('dotenv').config();

const express = require('express');
const path = require('path');
const crypto = require('crypto');
const fs = require('fs');
const midtransClient = require('midtrans-client');
const QRCode = require('qrcode');

const app = express();
const PORT = process.env.PORT || 3000;
const DATA_DIR = path.join(__dirname, 'data');
const ORDERS_FILE = path.join(DATA_DIR, 'orders.json');

if (!process.env.MIDTRANS_SERVER_KEY || !process.env.MIDTRANS_CLIENT_KEY) {
  console.error('MIDTRANS_SERVER_KEY dan MIDTRANS_CLIENT_KEY wajib diisi di file .env');
  process.exit(1);
}

const snap = new midtransClient.Snap({
  isProduction: false,
  serverKey: process.env.MIDTRANS_SERVER_KEY
});

const TIERS = {
  ps1: { name: 'Pre-sale 1', price: 20000, open: true },
  ps2: { name: 'Pre-sale 2', price: 25000, open: false },
  ps3: { name: 'Pre-sale 3', price: 35000, open: false }
};

fs.mkdirSync(DATA_DIR, { recursive: true });
if (!fs.existsSync(ORDERS_FILE)) fs.writeFileSync(ORDERS_FILE, '{}');

function readOrders() {
  return JSON.parse(fs.readFileSync(ORDERS_FILE, 'utf8'));
}

function writeOrders(orders) {
  fs.writeFileSync(ORDERS_FILE, JSON.stringify(orders, null, 2));
}

function createOrderId() {
  return 'TJ-' + Date.now().toString(36).toUpperCase() + '-' + crypto.randomBytes(3).toString('hex').toUpperCase();
}

function normalizePhone(phone) {
  let value = String(phone || '').replace(/\D/g, '');
  if (value.startsWith('0')) value = '62' + value.slice(1);
  if (!value.startsWith('62')) value = '62' + value;
  return value;
}

async function sendEmail(order, tickets) {
  if (!process.env.RESEND_API_KEY || !process.env.EMAIL_FROM) {
    return { sent: false, reason: 'Email belum dikonfigurasi.' };
  }

  const ticketRows = tickets.map(ticket => `
    <div style="border:1px solid #ddd;padding:18px;margin:16px 0;text-align:center">
      <h2>${ticket.ticketCode}</h2>
      <p>${order.sesi}</p>
      <img src="cid:${ticket.ticketCode}" alt="QR Code ${ticket.ticketCode}" width="220" height="220">
    </div>
  `).join('');

  const attachments = [];
  for (const ticket of tickets) {
    const dataUrl = await QRCode.toDataURL(ticket.qrPayload, { width: 500, margin: 2 });
    const base64 = dataUrl.split(',')[1];
    attachments.push({
      filename: `${ticket.ticketCode}.png`,
      content: base64,
      content_id: ticket.ticketCode
    });
  }

  const html = `
    <div style="font-family:Arial,sans-serif;max-width:620px;margin:auto;color:#241414">
      <h1>Timeless Jodoh</h1>
      <h2>E-Ticket Anda</h2>
      <p>Halo ${order.nama}, pembayaran Anda telah dikonfirmasi.</p>
      <p>Pesanan: ${order.orderId}<br>Sesi: ${order.sesi}</p>
      ${ticketRows}
      <p>Tunjukkan QR Code masing-masing tiket kepada petugas saat masuk venue. Setiap QR hanya berlaku satu kali.</p>
    </div>
  `;

  const response = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${process.env.RESEND_API_KEY}`,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify({
      from: process.env.EMAIL_FROM,
      to: [order.email],
      subject: 'E-Ticket Timeless Jodoh',
      html,
      attachments
    })
  });

  if (!response.ok) {
    const detail = await response.text();
    throw new Error(`Email gagal dikirim: ${detail}`);
  }

  return { sent: true };
}

async function sendWhatsApp(order, tickets) {
  const token = process.env.WHATSAPP_ACCESS_TOKEN;
  const phoneNumberId = process.env.WHATSAPP_PHONE_NUMBER_ID;
  const templateName = process.env.WHATSAPP_TEMPLATE_NAME;
  const apiVersion = process.env.WHATSAPP_API_VERSION || 'v21.0';

  if (!token || !phoneNumberId || !templateName) {
    return { sent: false, reason: 'WhatsApp Cloud API belum dikonfigurasi.' };
  }

  const phone = normalizePhone(order.wa);
  const results = [];

  for (const ticket of tickets) {
    const qrBuffer = await QRCode.toBuffer(ticket.qrPayload, { width: 500, margin: 2 });
    const form = new FormData();
    form.append('messaging_product', 'whatsapp');
    form.append('file', new Blob([qrBuffer], { type: 'image/png' }), `${ticket.ticketCode}.png`);
    form.append('type', 'image/png');

    const uploadResponse = await fetch(`https://graph.facebook.com/${apiVersion}/${phoneNumberId}/media`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}` },
      body: form
    });

    const uploadData = await uploadResponse.json();
    if (!uploadResponse.ok) throw new Error(`Upload QR WhatsApp gagal: ${JSON.stringify(uploadData)}`);

    const sendResponse = await fetch(`https://graph.facebook.com/${apiVersion}/${phoneNumberId}/messages`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        messaging_product: 'whatsapp',
        to: phone,
        type: 'template',
        template: {
          name: templateName,
          language: { code: process.env.WHATSAPP_TEMPLATE_LANGUAGE || 'id' },
          components: [
            {
              type: 'header',
              parameters: [{ type: 'image', image: { id: uploadData.id } }]
            },
            {
              type: 'body',
              parameters: [
                { type: 'text', text: order.nama },
                { type: 'text', text: ticket.ticketCode },
                { type: 'text', text: order.sesi }
              ]
            }
          ]
        }
      })
    });

    const sendData = await sendResponse.json();
    if (!sendResponse.ok) throw new Error(`WhatsApp gagal dikirim: ${JSON.stringify(sendData)}`);
    results.push(sendData);
  }

  return { sent: true, results };
}

async function issueTickets(order) {
  if (order.tickets && order.tickets.length) return order.tickets;

  const tickets = [];
  for (let index = 0; index < order.qty; index++) {
    const ticketCode = 'TJT-' + crypto.randomBytes(5).toString('hex').toUpperCase();
    const token = crypto.randomBytes(32).toString('hex');
    const qrPayload = `TIMELESS-JODOH|${ticketCode}|${token}`;
    const qrDataUrl = await QRCode.toDataURL(qrPayload, { width: 320, margin: 2 });

    tickets.push({
      ticketCode,
      token,
      qrPayload,
      qrDataUrl,
      status: 'valid',
      createdAt: new Date().toISOString()
    });
  }

  order.tickets = tickets;
  order.ticketIssuedAt = new Date().toISOString();
  return tickets;
}

async function deliverTickets(order) {
  if (!order.tickets || !order.tickets.length) return;

  if (!order.emailDelivery || !order.emailDelivery.sent) {
    try {
      order.emailDelivery = await sendEmail(order, order.tickets);
    } catch (error) {
      order.emailDelivery = { sent: false, error: error.message };
      console.error(error.message);
    }
  }

  if (!order.whatsappDelivery || !order.whatsappDelivery.sent) {
    try {
      order.whatsappDelivery = await sendWhatsApp(order, order.tickets);
    } catch (error) {
      order.whatsappDelivery = { sent: false, error: error.message };
      console.error(error.message);
    }
  }

  const orders = readOrders();
  orders[order.orderId] = order;
  writeOrders(orders);
}

async function getMidtransStatus(orderId) {
  const encodedOrderId = encodeURIComponent(orderId);
  const authorization = Buffer.from(`${process.env.MIDTRANS_SERVER_KEY}:`).toString('base64');
  const response = await fetch(`https://api.sandbox.midtrans.com/v2/${encodedOrderId}/status`, {
    method: 'GET',
    headers: {
      Accept: 'application/json',
      'Content-Type': 'application/json',
      Authorization: `Basic ${authorization}`
    }
  });

  const data = await response.json().catch(() => ({}));

  if (!response.ok) {
    const error = new Error(data.status_message || `Midtrans status API returned HTTP ${response.status}`);
    error.statusCode = response.status;
    error.midtransResponse = data;
    throw error;
  }

  return data;
}

async function applyMidtransStatus(orderId) {
  const orders = readOrders();
  const order = orders[orderId];
  if (!order) return null;

  const statusResponse = await getMidtransStatus(orderId);
  const transactionStatus = String(statusResponse.transaction_status || '').toLowerCase();
  const fraudStatus = String(statusResponse.fraud_status || '').toLowerCase();

  console.log(`[Midtrans status] ${orderId}: ${transactionStatus || 'UNKNOWN'} (${statusResponse.status_message || 'no message'})`);

  if (transactionStatus === 'settlement' || (transactionStatus === 'capture' && fraudStatus === 'accept')) {
    order.status = 'paid';
    order.paidAt = order.paidAt || new Date().toISOString();
    await issueTickets(order);
  } else if (['pending', 'deny', 'cancel', 'expire', 'failure'].includes(transactionStatus)) {
    if (order.status !== 'paid') order.status = transactionStatus;
  }

  order.paymentType = statusResponse.payment_type || null;
  order.transactionStatus = transactionStatus || null;
  order.midtransStatusMessage = statusResponse.status_message || null;
  order.midtransStatusCode = statusResponse.status_code || null;
  order.midtransTransactionId = statusResponse.transaction_id || null;
  order.updatedAt = new Date().toISOString();
  orders[orderId] = order;
  writeOrders(orders);

  if (order.status === 'paid') await deliverTickets(order);
  return order;
}

app.use(express.json());
app.use(express.static(path.join(__dirname, '..', 'public')));

app.get('/api/config', (req, res) => {
  res.json({ clientKey: process.env.MIDTRANS_CLIENT_KEY });
});

app.post('/api/create-transaction', async (req, res) => {
  try {
    const { nama, email, wa, sesi, tierId, qty } = req.body;
    const tier = TIERS[tierId];
    const quantity = Number(qty);

    if (typeof nama !== 'string' || nama.trim().length < 3) return res.status(400).json({ error: 'Nama lengkap tidak valid.' });
    if (typeof email !== 'string' || !/^\S+@\S+\.\S+$/.test(email)) return res.status(400).json({ error: 'Email tidak valid.' });
    if (typeof wa !== 'string' || !/^(\+62|62|0)8\d{7,12}$/.test(wa)) return res.status(400).json({ error: 'Nomor WhatsApp tidak valid.' });
    if (!tier || !tier.open) return res.status(400).json({ error: 'Tahap tiket belum dibuka.' });
    if (!Number.isInteger(quantity) || quantity < 1 || quantity > 6) return res.status(400).json({ error: 'Jumlah tiket harus antara 1 sampai 6.' });
    if (!['Sesi 1 · 13.00 WIB', 'Sesi 2 · 19.30 WIB'].includes(sesi)) return res.status(400).json({ error: 'Pilihan sesi tidak valid.' });

    const orderId = createOrderId();
    const total = tier.price * quantity;
    const order = {
      orderId,
      nama: nama.trim(),
      email: email.trim(),
      wa: wa.trim(),
      sesi,
      tierId,
      tierName: tier.name,
      unitPrice: tier.price,
      qty: quantity,
      total,
      status: 'pending',
      createdAt: new Date().toISOString()
    };

    const transaction = await snap.createTransaction({
      transaction_details: { order_id: orderId, gross_amount: total },
      item_details: [{ id: tierId, price: tier.price, quantity, name: `${tier.name} - ${sesi}` }],
      customer_details: { first_name: nama.trim(), email: email.trim(), phone: wa.trim() },
      callbacks: { finish: process.env.FINISH_URL || 'http://localhost:3000/' }
    });

    const orders = readOrders();
    orders[orderId] = order;
    writeOrders(orders);

    res.json({ orderId, token: transaction.token, redirectUrl: transaction.redirect_url });
  } catch (error) {
    console.error('Create transaction error:', error.message);
    res.status(500).json({ error: 'Tidak dapat membuat transaksi. Periksa konfigurasi Midtrans Sandbox.' });
  }
});

app.post('/api/midtrans-notification', async (req, res) => {
  try {
    const orderId = req.body.order_id;
    const statusResponse = await snap.transaction.status(orderId);
    const order = await applyMidtransStatus(orderId);
    if (!order) return res.status(404).json({ error: 'Pesanan tidak ditemukan.' });
    res.status(200).json({ message: 'Notification processed.', status: statusResponse.transaction_status });
  } catch (error) {
    console.error('Notification error:', error.message);
    res.status(500).json({ error: 'Gagal memproses notifikasi.' });
  }
});

app.get('/api/orders/:orderId', async (req, res) => {
  try {
    const order = await applyMidtransStatus(req.params.orderId);
    if (!order) return res.status(404).json({ error: 'Pesanan tidak ditemukan.' });

    res.json({
      orderId: order.orderId,
      status: order.status,
      transactionStatus: order.transactionStatus || null,
      midtransStatusMessage: order.midtransStatusMessage || null,
      midtransStatusCode: order.midtransStatusCode || null,
      midtransTransactionId: order.midtransTransactionId || null,
      total: order.total,
      tierName: order.tierName,
      qty: order.qty,
      sesi: order.sesi,
      tickets: order.status === 'paid' ? (order.tickets || []).map(ticket => ({
        ticketCode: ticket.ticketCode,
        sesi: order.sesi,
        qrDataUrl: ticket.qrDataUrl
      })) : [],
      delivery: {
        email: order.emailDelivery?.sent ? 'sent' : 'pending',
        whatsapp: order.whatsappDelivery?.sent ? 'sent' : 'pending'
      }
    });
  } catch (error) {
    console.error('Order status error:', error.message, error.midtransResponse || '');
    res.status(502).json({
      error: 'Backend gagal mengambil status terbaru dari Midtrans.',
      detail: error.message,
      midtransStatusCode: error.statusCode || null,
      midtransResponse: error.midtransResponse || null
    });
  }
});

app.listen(PORT, () => {
  console.log(`Timeless Jodoh berjalan di http://localhost:${PORT}`);
});
