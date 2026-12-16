require("dotenv").config();

const express = require("express");
const path = require("path");
const crypto = require("crypto");
const fs = require("fs");
const midtransClient = require("midtrans-client");
const QRCode = require("qrcode");

const app = express();
const PORT = process.env.PORT || 3000;
const DATA_DIR = path.join(__dirname, "data");
const ORDERS_FILE = path.join(DATA_DIR, "orders.json");
const RESERVATION_MINUTES = 15;
const SESSIONS = ["Sesi 1 · 13.00 WIB", "Sesi 2 · 19.30 WIB"];
const TIERS = {
    ps1: { name: "Pre-sale 1", price: 20000, quota: { [SESSIONS[0]]: 10, [SESSIONS[1]]: 20 } },
    ps2: { name: "Pre-sale 2", price: 25000, quota: { [SESSIONS[0]]: 15, [SESSIONS[1]]: 25 } },
    ps3: { name: "Pre-sale 3", price: 35000, quota: { [SESSIONS[0]]: 176, [SESSIONS[1]]: 255 } },
};
const TIER_IDS = Object.keys(TIERS);

if (!process.env.MIDTRANS_SERVER_KEY || !process.env.MIDTRANS_CLIENT_KEY) {
    console.error("MIDTRANS_SERVER_KEY dan MIDTRANS_CLIENT_KEY wajib diisi di file .env");
    process.exit(1);
}

const snap = new midtransClient.Snap({
    isProduction: false,
    serverKey: process.env.MIDTRANS_SERVER_KEY,
});

fs.mkdirSync(DATA_DIR, { recursive: true });
if (!fs.existsSync(ORDERS_FILE)) fs.writeFileSync(ORDERS_FILE, "{}");

let dataQueue = Promise.resolve();
function withDataLock(task) {
    const result = dataQueue.then(task, task);
    dataQueue = result.catch(() => {});
    return result;
}

function readOrders() {
    return JSON.parse(fs.readFileSync(ORDERS_FILE, "utf8"));
}

function writeOrders(orders) {
    const tempFile = `${ORDERS_FILE}.tmp`;
    fs.writeFileSync(tempFile, JSON.stringify(orders, null, 2));
    fs.renameSync(tempFile, ORDERS_FILE);
}

function normalizeWhatsApp(value) {
    let digits = String(value || "").replace(/\D/g, "");
    if (digits.startsWith("0")) digits = "62" + digits.slice(1);
    else if (!digits.startsWith("62")) digits = "62" + digits;
    return digits;
}

function normalizeEmail(value) {
    return String(value || "")
        .trim()
        .toLowerCase();
}

function createOrderId() {
    return "TJ-" + Date.now().toString(36).toUpperCase() + "-" + crypto.randomBytes(3).toString("hex").toUpperCase();
}

function isReservationActive(order, now = Date.now()) {
    if (order.status === "paid") return true;
    if (order.status !== "pending") return false;
    const expiresAt = Date.parse(order.reservationExpiresAt || "");
    return Number.isFinite(expiresAt) && expiresAt > now;
}

function getSessionInventory(orders, sesi) {
    const used = { ps1: 0, ps2: 0, ps3: 0 };
    const now = Date.now();

    for (const order of Object.values(orders)) {
        if (order.sesi !== sesi || !used.hasOwnProperty(order.tierId) || !isReservationActive(order, now)) continue;
        used[order.tierId] += Number(order.qty) || 0;
    }

    let activeTierId = null;
    for (const tierId of TIER_IDS) {
        if (used[tierId] < TIERS[tierId].quota[sesi]) {
            activeTierId = tierId;
            break;
        }
    }

    return {
        sesi,
        sold: TIER_IDS.reduce((sum, id) => sum + Math.min(used[id], TIERS[id].quota[sesi]), 0),
        total: TIER_IDS.reduce((sum, id) => sum + TIERS[id].quota[sesi], 0),
        activeTierId,
        tiers: TIER_IDS.map((tierId) => ({
            id: tierId,
            name: TIERS[tierId].name,
            price: TIERS[tierId].price,
            quota: TIERS[tierId].quota[sesi],
            used: Math.min(used[tierId], TIERS[tierId].quota[sesi]),
            remaining: Math.max(0, TIERS[tierId].quota[sesi] - used[tierId]),
            open: tierId === activeTierId,
        })),
    };
}

async function sendEmail(order, tickets) {
    if (!process.env.RESEND_API_KEY || !process.env.EMAIL_FROM) {
        return { sent: false, reason: "Email belum dikonfigurasi." };
    }

    const ticketRows = tickets
        .map(
            (ticket) => `
    <div style="border:1px solid #ddd;padding:18px;margin:16px 0;text-align:center">
      <h2>${ticket.ticketCode}</h2>
      <p>${order.sesi}</p>
      <img src="cid:${ticket.ticketCode}" alt="QR Code ${ticket.ticketCode}" width="220" height="220">
    </div>
  `,
        )
        .join("");

    const attachments = [];
    for (const ticket of tickets) {
        const dataUrl = await QRCode.toDataURL(ticket.qrPayload, { width: 500, margin: 2 });
        attachments.push({
            filename: `${ticket.ticketCode}.png`,
            content: dataUrl.split(",")[1],
            content_id: ticket.ticketCode,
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

    const response = await fetch("https://api.resend.com/emails", {
        method: "POST",
        headers: {
            Authorization: `Bearer ${process.env.RESEND_API_KEY}`,
            "Content-Type": "application/json",
        },
        body: JSON.stringify({
            from: process.env.EMAIL_FROM,
            to: [order.email],
            subject: "E-Ticket Timeless Jodoh",
            html,
            attachments,
        }),
    });

    if (!response.ok) throw new Error(`Email gagal dikirim: ${await response.text()}`);
    return { sent: true };
}

async function issueTickets(order) {
    if (order.tickets && order.tickets.length) return order.tickets;
    const tickets = [];

    for (let index = 0; index < order.qty; index++) {
        const ticketCode = "TJT-" + crypto.randomBytes(5).toString("hex").toUpperCase();
        const token = crypto.randomBytes(32).toString("hex");
        const qrPayload = `TIMELESS-JODOH|${ticketCode}|${token}`;
        const qrDataUrl = await QRCode.toDataURL(qrPayload, { width: 320, margin: 2 });
        tickets.push({ ticketCode, token, qrPayload, qrDataUrl, status: "valid", createdAt: new Date().toISOString() });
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
    await withDataLock(() => {
        const orders = readOrders();
        if (!orders[order.orderId]) return;
        orders[order.orderId].emailDelivery = order.emailDelivery;
        writeOrders(orders);
    });
}

async function getMidtransStatus(orderId) {
    const encodedOrderId = encodeURIComponent(orderId);
    const authorization = Buffer.from(`${process.env.MIDTRANS_SERVER_KEY}:`).toString("base64");
    const response = await fetch(`https://api.sandbox.midtrans.com/v2/${encodedOrderId}/status`, {
        method: "GET",
        headers: {
            Accept: "application/json",
            "Content-Type": "application/json",
            Authorization: `Basic ${authorization}`,
        },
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
    const existing = readOrders()[orderId];
    if (!existing) return null;
    const statusResponse = await getMidtransStatus(orderId);
    const transactionStatus = String(statusResponse.transaction_status || "").toLowerCase();
    const fraudStatus = String(statusResponse.fraud_status || "").toLowerCase();
    let order;

    await withDataLock(async () => {
        const orders = readOrders();
        order = orders[orderId];
        if (!order) return;

        if (transactionStatus === "settlement" || (transactionStatus === "capture" && fraudStatus === "accept")) {
            order.status = "paid";
            order.paidAt = order.paidAt || new Date().toISOString();
            await issueTickets(order);
        } else if (["pending", "deny", "cancel", "expire", "failure"].includes(transactionStatus) && order.status !== "paid") {
            order.status = transactionStatus;
        }

        order.paymentType = statusResponse.payment_type || null;
        order.transactionStatus = transactionStatus || null;
        order.midtransStatusMessage = statusResponse.status_message || null;
        order.midtransStatusCode = statusResponse.status_code || null;
        order.midtransTransactionId = statusResponse.transaction_id || null;
        order.updatedAt = new Date().toISOString();
        orders[orderId] = order;
        writeOrders(orders);
    });

    if (order && order.status === "paid") await deliverTickets(order);
    return order;
}

app.use(express.json());
app.use(express.static(path.join(__dirname, "..", "public")));

app.get("/api/config", (req, res) => {
    res.json({ clientKey: process.env.MIDTRANS_CLIENT_KEY });
});

app.get("/api/inventory", (req, res) => {
    const sesi = req.query.sesi;
    if (!SESSIONS.includes(sesi)) return res.status(400).json({ error: "Pilihan sesi tidak valid." });
    const inventory = getSessionInventory(readOrders(), sesi);
    res.json(inventory);
});

app.post("/api/create-transaction", async (req, res) => {
    let orderId;
    try {
        const { nama, email, wa, sesi, tierId, qty } = req.body;
        const quantity = Number(qty);

        if (typeof nama !== "string" || nama.trim().length < 3) return res.status(400).json({ error: "Nama lengkap tidak valid." });
        if (typeof email !== "string" || !/^\S+@\S+\.\S+$/.test(email)) return res.status(400).json({ error: "Email tidak valid." });
        if (typeof wa !== "string" || !/^(\+62|62|0)8\d{7,12}$/.test(wa)) return res.status(400).json({ error: "Nomor WhatsApp tidak valid." });
        if (!SESSIONS.includes(sesi)) return res.status(400).json({ error: "Pilihan sesi tidak valid." });
        if (quantity !== 1) return res.status(400).json({ error: "Setiap pembeli hanya dapat membeli 1 tiket." });
        if (!TIERS[tierId]) return res.status(400).json({ error: "Tahap tiket tidak valid." });

        orderId = createOrderId();
        const order = {
            orderId,
            nama: nama.trim(),
            email: email.trim(),
            wa: normalizeWhatsApp(wa),
            sesi,
            tierId,
            tierName: TIERS[tierId].name,
            unitPrice: TIERS[tierId].price,
            qty: quantity,
            total: TIERS[tierId].price * quantity,
            status: "pending",
            createdAt: new Date().toISOString(),
            reservationExpiresAt: new Date(Date.now() + RESERVATION_MINUTES * 60000).toISOString(),
        };

        const reservation = await withDataLock(() => {
            const orders = readOrders();
            const normalizedEmail = normalizeEmail(email);
            const normalizedWa = normalizeWhatsApp(wa);
            const existingBuyerOrder = Object.values(orders).find((existing) => {
                const sameEmail = normalizeEmail(existing.email) === normalizedEmail;
                const sameWhatsApp = normalizeWhatsApp(existing.wa) === normalizedWa;
                const hasActiveOrder = existing.status === "paid" || (existing.status === "pending" && isReservationActive(existing));
                return hasActiveOrder && (sameEmail || sameWhatsApp);
            });
            if (existingBuyerOrder) {
                return { error: "Email atau nomor WhatsApp ini sudah memiliki tiket atau pesanan yang masih menunggu pembayaran. Satu orang hanya dapat membeli 1 tiket." };
            }
            const inventory = getSessionInventory(orders, sesi);
            const selectedTier = inventory.tiers.find((tier) => tier.id === tierId);
            if (!selectedTier || !selectedTier.open) {
                const active = inventory.tiers.find((tier) => tier.open);
                return { error: active ? `${active.name} sedang berlaku. Silakan pilih tahap tiket yang tersedia.` : "Tiket untuk sesi ini sudah habis." };
            }
            if (selectedTier.remaining < quantity) {
                return { error: `Sisa tiket ${selectedTier.name} untuk sesi ini hanya ${selectedTier.remaining}.` };
            }
            orders[orderId] = order;
            writeOrders(orders);
            return { order };
        });

        if (reservation.error) return res.status(409).json({ error: reservation.error });

        const transaction = await snap.createTransaction({
            transaction_details: { order_id: orderId, gross_amount: order.total },
            item_details: [{ id: tierId, price: order.unitPrice, quantity, name: `${order.tierName} - ${sesi}` }],
            customer_details: { first_name: order.nama, email: order.email, phone: order.wa },
            expiry: {
                start_time: (() => {
                    const parts = new Intl.DateTimeFormat("en-CA", {
                        timeZone: "Asia/Jakarta",
                        year: "numeric",
                        month: "2-digit",
                        day: "2-digit",
                        hour: "2-digit",
                        minute: "2-digit",
                        second: "2-digit",
                        hourCycle: "h23",
                    }).formatToParts(new Date());
                    const value = Object.fromEntries(parts.map((part) => [part.type, part.value]));
                    return `${value.year}-${value.month}-${value.day} ${value.hour}:${value.minute}:${value.second} +0700`;
                })(),
                unit: "minute",
                duration: RESERVATION_MINUTES,
            },
            callbacks: { finish: process.env.FINISH_URL || "http://localhost:3000/" },
        });

        res.json({ orderId, token: transaction.token, redirectUrl: transaction.redirect_url });
    } catch (error) {
        if (orderId) {
            await withDataLock(() => {
                const orders = readOrders();
                if (orders[orderId] && orders[orderId].status === "pending") {
                    orders[orderId].status = "failure";
                    orders[orderId].reservationReleasedAt = new Date().toISOString();
                    writeOrders(orders);
                }
            });
        }
        console.error("Create transaction error:", error.message);
        res.status(500).json({ error: "Tidak dapat membuat transaksi. Periksa konfigurasi Midtrans Sandbox." });
    }
});

app.post("/api/midtrans-notification", async (req, res) => {
    try {
        const orderId = req.body.order_id;
        const order = await applyMidtransStatus(orderId);
        if (!order) return res.status(404).json({ error: "Pesanan tidak ditemukan." });
        res.status(200).json({ message: "Notification processed.", status: order.transactionStatus });
    } catch (error) {
        console.error("Notification error:", error.message);
        res.status(500).json({ error: "Gagal memproses notifikasi." });
    }
});

app.get("/api/orders/:orderId", async (req, res) => {
    try {
        const order = await applyMidtransStatus(req.params.orderId);
        if (!order) return res.status(404).json({ error: "Pesanan tidak ditemukan." });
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
            tickets:
                order.status === "paid"
                    ? (order.tickets || []).map((ticket) => ({
                          ticketCode: ticket.ticketCode,
                          sesi: order.sesi,
                          qrDataUrl: ticket.qrDataUrl,
                      }))
                    : [],
            delivery: { email: order.emailDelivery?.sent ? "sent" : "pending" },
        });
    } catch (error) {
        console.error("Order status error:", error.message, error.midtransResponse || "");
        res.status(502).json({
            error: "Backend gagal mengambil status terbaru dari Midtrans.",
            detail: error.message,
            midtransStatusCode: error.statusCode || null,
            midtransResponse: error.midtransResponse || null,
        });
    }
});

app.listen(PORT, () => {
    console.log(`Timeless Jodoh berjalan di http://localhost:${PORT}`);
});
