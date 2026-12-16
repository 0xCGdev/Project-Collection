require("dotenv").config();

const express = require("express");
const path = require("path");
const crypto = require("crypto");
const fs = require("fs");

const app = express();
const PORT = Number(process.env.PORT || 3001);
const FRONTEND = path.resolve(__dirname, "..", "frontend");
const PROJECT_ROOT = path.resolve(__dirname, "..", "..");
// Resolve database path relative to this server file, not the terminal's
// current working directory. This avoids accidentally reading another file.
const ORDERS_FILE = process.env.EVENT_ORDERS_FILE ? path.resolve(__dirname, process.env.EVENT_ORDERS_FILE) : path.join(PROJECT_ROOT, "event-page", "server", "data", "orders.json");

const SESSION_MS = 8 * 60 * 60 * 1000;
const sessions = new Map();
const attempts = new Map();
let queue = Promise.resolve();

app.disable("x-powered-by");
app.use(express.json({ limit: "10kb" }));

function locked(task) {
    const result = queue.then(task, task);
    queue = result.catch(() => {});
    return result;
}

function readOrders() {
    if (!fs.existsSync(ORDERS_FILE)) {
        throw new Error(`Database tidak ditemukan: ${ORDERS_FILE}`);
    }

    return JSON.parse(fs.readFileSync(ORDERS_FILE, "utf8"));
}

function writeOrders(orders) {
    const tempFile = `${ORDERS_FILE}.${process.pid}.tmp`;
    fs.writeFileSync(tempFile, JSON.stringify(orders, null, 2));
    fs.renameSync(tempFile, ORDERS_FILE);
}

function auth(req, res, next) {
    const token = String(req.headers.authorization || "").replace(/^Bearer\s+/i, "");
    const session = sessions.get(token);

    if (!session || session.expiresAt <= Date.now()) {
        if (token) sessions.delete(token);
        return res.status(401).json({
            error: "Sesi scanner berakhir. Silakan login kembali.",
        });
    }

    session.expiresAt = Date.now() + SESSION_MS;
    next();
}

// Login scanner
app.post("/api/scanner/login", (req, res) => {
    const ip = req.ip || req.socket.remoteAddress || "unknown";
    const attempt = attempts.get(ip) || { count: 0, blockedUntil: 0 };

    if (attempt.blockedUntil > Date.now()) {
        return res.status(429).json({
            error: "Terlalu banyak percobaan. Coba lagi beberapa menit.",
        });
    }

    const expected = Buffer.from(String(process.env.SCANNER_PASSWORD || ""));
    const supplied = Buffer.from(String(req.body?.password || ""));

    if (!expected.length) {
        return res.status(503).json({
            error: "SCANNER_PASSWORD belum diatur di .env.",
        });
    }

    const valid = expected.length === supplied.length && crypto.timingSafeEqual(expected, supplied);

    if (!valid) {
        attempt.count++;

        if (attempt.count >= 5) {
            attempt.count = 0;
            attempt.blockedUntil = Date.now() + 5 * 60 * 1000;
        }

        attempts.set(ip, attempt);
        return res.status(401).json({
            error: "Password scanner tidak sesuai.",
        });
    }

    attempts.delete(ip);
    const token = crypto.randomBytes(32).toString("hex");
    sessions.set(token, { expiresAt: Date.now() + SESSION_MS });

    res.json({ token, expiresIn: SESSION_MS });
});

// Statistik tiket
app.get("/api/scanner/stats", auth, (req, res) => {
    try {
        const stats = {
            total: 0,
            checkedIn: 0,
            remaining: 0,
            sessions: {},
        };

        for (const order of Object.values(readOrders())) {
            if (!Array.isArray(order.tickets)) continue;

            const sessionName = order.sesi || "Tidak diketahui";
            stats.sessions[sessionName] ||= {
                total: 0,
                checkedIn: 0,
                remaining: 0,
            };

            for (const ticket of order.tickets) {
                stats.total++;
                stats.sessions[sessionName].total++;

                if (ticket.status === "used" || ticket.checkedInAt) {
                    stats.checkedIn++;
                    stats.sessions[sessionName].checkedIn++;
                } else {
                    stats.remaining++;
                }
            }
        }

        for (const session of Object.values(stats.sessions)) {
            session.remaining = session.total - session.checkedIn;
        }

        res.json(stats);
    } catch (error) {
        console.error("Scanner stats error:", error);
        res.status(500).json({
            error: "Gagal membaca database tiket. Periksa EVENT_ORDERS_FILE.",
        });
    }
});

// Validasi QR dan check-in tiket
app.post("/api/scanner/check-in", auth, async (req, res) => {
    const payload = String(req.body?.payload || "").trim();

    if (!payload || payload.length > 500) {
        return res.status(400).json({
            valid: false,
            code: "INVALID",
            error: "QR Code tidak terbaca atau format tidak valid.",
        });
    }

    try {
        let result;

        await locked(() => {
            const orders = readOrders();
            let owner;
            let ticketFound;

            // Normalisasi hanya karakter whitespace di awal/akhir.
            // Format QR tetap harus memiliki prefix, ticketCode, dan token yang cocok.
            const normalizedPayload = payload.replace(/^\\uFEFF/, "").trim();
            const payloadParts = normalizedPayload.split("|");
            const isExpectedFormat = payloadParts.length === 3 && payloadParts[0].trim().toUpperCase() === "TIMELESS-JODOH" && payloadParts[1].trim().length > 0 && payloadParts[2].trim().length > 0;

            // Kolom input manual pada halaman Scanner mengirim ticketCode saja
            // (contoh: TJT-E99B0E596B), bukan qrPayload lengkap.
            const isTicketCodeOnly = !normalizedPayload.includes("|");

            for (const order of Object.values(orders)) {
                if (!Array.isArray(order.tickets)) continue;

                const found = order.tickets.find((ticket) => {
                    const savedPayload = String(ticket.qrPayload || "")
                        .replace(/^\\uFEFF/, "")
                        .trim();
                    if (savedPayload === normalizedPayload) return true;

                    // QR kamera: cocokkan ticketCode DAN token.
                    if (
                        isExpectedFormat &&
                        String(ticket.ticketCode || "")
                            .trim()
                            .toUpperCase() === payloadParts[1].trim().toUpperCase() &&
                        String(ticket.token || "")
                            .trim()
                            .toLowerCase() === payloadParts[2].trim().toLowerCase()
                    )
                        return true;

                    // Input manual: cocokkan kode tiket persis.
                    return (
                        isTicketCodeOnly &&
                        String(ticket.ticketCode || "")
                            .trim()
                            .toUpperCase() === normalizedPayload.toUpperCase()
                    );
                });

                if (found) {
                    owner = order;
                    ticketFound = found;
                    break;
                }
            }

            if (!ticketFound) {
                const ticketCount = Object.values(orders).reduce((sum, order) => sum + (Array.isArray(order.tickets) ? order.tickets.length : 0), 0);
                console.warn(
                    "[SCANNER] QR tidak ditemukan.",
                    JSON.stringify({
                        database: ORDERS_FILE,
                        orders: Object.keys(orders).length,
                        tickets: ticketCount,
                        scannedTicketCode: isExpectedFormat ? payloadParts[1] : isTicketCodeOnly ? normalizedPayload : "format-tidak-dikenali",
                    }),
                );
                result = {
                    status: 404,
                    body: {
                        valid: false,
                        code: "INVALID",
                        error: "QR Code tidak terdaftar dalam database tiket.",
                    },
                };
                return;
            }

            if (ticketFound.status === "used" || ticketFound.checkedInAt) {
                result = {
                    status: 409,
                    body: {
                        valid: false,
                        code: "ALREADY_USED",
                        error: "Tiket ini sudah pernah digunakan.",
                        ticket: {
                            ticketCode: ticketFound.ticketCode,
                            nama: owner.nama,
                            sesi: owner.sesi,
                            checkedInAt: ticketFound.checkedInAt || null,
                        },
                    },
                };
                return;
            }

            ticketFound.status = "used";
            ticketFound.checkedInAt = new Date().toISOString();
            ticketFound.checkedInBy = "scanner";
            owner.updatedAt = new Date().toISOString();

            writeOrders(orders);

            result = {
                status: 200,
                body: {
                    valid: true,
                    code: "CHECKED_IN",
                    message: "Check-in berhasil. Selamat menikmati pertunjukan!",
                    ticket: {
                        ticketCode: ticketFound.ticketCode,
                        nama: owner.nama,
                        sesi: owner.sesi,
                        checkedInAt: ticketFound.checkedInAt,
                    },
                },
            };
        });

        res.status(result.status).json(result.body);
    } catch (error) {
        console.error("Scanner check-in error:", error);
        res.status(500).json({
            valid: false,
            error: "Terjadi kesalahan saat memvalidasi tiket.",
        });
    }
});

// Port 3001 hanya menyajikan aplikasi QR Scanner.
app.use(express.static(FRONTEND));

app.get("/", (req, res) => {
    const scannerIndex = path.join(FRONTEND, "index.html");

    if (!fs.existsSync(scannerIndex)) {
        return res.status(404).send("Scanner frontend tidak ditemukan. Pastikan folder scanner/frontend berisi index.html.");
    }

    res.sendFile(scannerIndex);
});

// Alias opsional agar URL lama /scanner tetap dapat dibuka.
app.get("/scanner", (req, res) => {
    res.redirect("/");
});

app.listen(PORT, () => {
    console.log(`QR Scanner backend berjalan di http://localhost:${PORT}`);
    console.log(`QR Scanner: http://localhost:${PORT}/`);
    console.log(`Scanner frontend: ${FRONTEND}`);
    console.log(`Ticket database: ${ORDERS_FILE}`);
});
