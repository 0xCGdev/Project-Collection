const TIERS = [
    { id: "ps1", name: "Pre-sale 1", price: 20000, open: true },
    { id: "ps2", name: "Pre-sale 2", price: 25000, open: false },
    { id: "ps3", name: "Pre-sale 3", price: 35000, open: false },
];

const EVENT = new Date("2027-01-19T13:00:00+07:00");
const rp = (n) => "Rp " + Number(n).toLocaleString("id-ID");
const $ = (id) => document.getElementById(id);
const qty = 1;
let activeOrderId = null;
let statusTimer = null;
let lastStatus = null;
let inventoryRequest = 0;
let currentInventory = null;
let inventoryLoaded = false;

function tick() {
    const t = EVENT - Date.now();
    if (t <= 0) {
        ["d", "h", "m", "s"].forEach((i) => ($(i).textContent = "0"));
        return;
    }
    const p = (n) => String(n).padStart(2, "0");
    $("d").textContent = Math.floor(t / 864e5);
    $("h").textContent = p(Math.floor(t / 36e5) % 24);
    $("m").textContent = p(Math.floor(t / 6e4) % 60);
    $("s").textContent = p(Math.floor(t / 1e3) % 60);
}

tick();
setInterval(tick, 1000);

function renderTiers(inventory) {
    currentInventory = inventory;
    inventoryLoaded = true;
    const activeId = inventory?.activeTierId || null;
    $("tiers").innerHTML = TIERS.map((t) => {
        const live = inventory?.tiers?.find((item) => item.id === t.id);
        const isOpen = Boolean(live?.open);
        const checked = isOpen ? "checked" : "";
        const disabled = isOpen ? "" : "disabled";
        const badge = isOpen ? "Sedang dibuka" : live?.remaining === 0 ? "Habis" : "Segera";
        return `<div class="tier"><input type="radio" name="tier" id="${t.id}" value="${t.id}" ${disabled} ${checked}>
      <label for="${t.id}"><span><b>${t.name}<span class="badge ${isOpen ? "" : "off"}">${badge}</span></b></span><span class="price">${rp(t.price)}</span></label></div>`;
    }).join("");
    if (!activeId) $("tiers").insertAdjacentHTML("beforeend", '<p class="inventory-empty">Tiket untuk sesi ini sudah habis.</p>');
    $("pay-button").disabled = !activeId;
}

async function loadInventory() {
    const requestId = ++inventoryRequest;
    const sesi = document.querySelector("input[name=sesi]:checked").value;
    inventoryLoaded = false;
    currentInventory = null;
    $("pay-button").disabled = true;
    try {
        const response = await fetch(`/api/inventory?sesi=${encodeURIComponent(sesi)}`);
        const inventory = await response.json();
        if (!response.ok) throw new Error(inventory.error || "Kuota tiket tidak dapat dimuat.");
        if (requestId !== inventoryRequest) return;
        renderTiers(inventory);
        render();
    } catch (error) {
        if (requestId !== inventoryRequest) return;
        $("tiers").innerHTML = '<p class="inventory-empty">Kuota tiket belum dapat dimuat. Silakan muat ulang halaman.</p>';
        $("pay-button").disabled = true;
        render();
    }
}

function state() {
    const selectedId = document.querySelector("input[name=tier]:checked")?.value;
    const tier = TIERS.find((t) => t.id === selectedId) || null;
    const sesi = document.querySelector("input[name=sesi]:checked").value;
    return { tier, sesi, total: tier ? tier.price * qty : 0 };
}

function render() {
    const s = state();
    $("o-sesi").textContent = s.sesi;
    $("o-tier").textContent = s.tier ? s.tier.name : "Tidak tersedia";
    $("o-price").textContent = s.tier ? rp(s.tier.price) : "—";
    $("o-qty").textContent = qty + " tiket";
    $("o-total").textContent = rp(s.total);
    if (!inventoryLoaded || !currentInventory?.activeTierId) $("pay-button").disabled = true;
}

$("form").addEventListener("change", (event) => {
    if (event.target.name === "sesi") loadInventory();
    render();
});

async function loadMidtransConfig() {
    const response = await fetch("/api/config");
    if (!response.ok) throw new Error("Konfigurasi pembayaran tidak dapat dimuat.");
    const config = await response.json();

    if (window.snap) return;

    await new Promise((resolve, reject) => {
        const script = document.createElement("script");
        script.src = "https://app.sandbox.midtrans.com/snap/snap.js";
        script.dataset.clientKey = config.clientKey;
        script.onload = resolve;
        script.onerror = () => reject(new Error("Gagal memuat halaman pembayaran Midtrans."));
        document.head.appendChild(script);
    });
}

function showTickets(tickets) {
    const container = $("ticket-results");
    container.innerHTML = "";
    tickets.forEach((ticket) => {
        const item = document.createElement("div");
        item.className = "ticket-item";
        const image = document.createElement("img");
        image.src = ticket.qrDataUrl;
        image.alt = "QR Code tiket " + ticket.ticketCode;
        const code = document.createElement("strong");
        code.textContent = ticket.ticketCode;
        const detail = document.createElement("small");
        detail.textContent = ticket.sesi;
        item.append(image, code, detail);
        container.appendChild(item);
    });
    container.hidden = tickets.length === 0;
    if (tickets.length) {
        $("done-title").textContent = "Pembayaran berhasil";
        $("done-description").textContent = "Tiket sudah diterbitkan. QR Code juga dikirim ke email jika layanan email sudah dikonfigurasi.";
        $("code").hidden = true;
    }
}

async function refreshOrderStatus(orderId) {
    try {
        const response = await fetch(`/api/orders/${encodeURIComponent(orderId)}`);
        if (!response.ok) return;
        const order = await response.json();
        const status = order.status;
        const labels = {
            pending: "Menunggu pembayaran. Tiket belum diterbitkan.",
            paid: "Pembayaran berhasil dikonfirmasi.",
            paid_unallocated: "Pembayaran diterima, tetapi kuota tiket sudah tidak tersedia. Silakan hubungi panitia untuk pemeriksaan dan pengembalian dana.",
            settlement: "Pembayaran berhasil dikonfirmasi.",
            capture: "Pembayaran berhasil dikonfirmasi.",
            deny: "Pembayaran ditolak.",
            cancel: "Pembayaran dibatalkan.",
            expire: "Pembayaran kedaluwarsa.",
        };
        $("payment-status").textContent = labels[status] || `Status pembayaran: ${status}`;

        if (status === "paid_unallocated") {
            clearInterval(statusTimer);
            $("done-title").textContent = "Pembayaran perlu diperiksa";
            $("done-description").textContent = order.allocationError || "Pembayaran diterima, tetapi tiket belum dapat diterbitkan. Silakan hubungi panitia.";
            $("pay-note").textContent = "Jangan melakukan pembayaran ulang untuk pesanan ini.";
        }

        if (["paid", "settlement", "capture"].includes(status)) {
            clearInterval(statusTimer);
            if (order.tickets && order.tickets.length) showTickets(order.tickets);
            const emailStatus = order.delivery?.email === "sent" ? "Email: terkirim" : "Email: belum terkirim / belum dikonfigurasi";
            $("pay-note").textContent = `Terima kasih. ${emailStatus}.`;
        }

        if (["deny", "cancel", "expire", "failure"].includes(status)) {
            clearInterval(statusTimer);
            loadInventory();
        }
        lastStatus = status;
    } catch (error) {
        $("payment-status").textContent = "Belum dapat memeriksa status pembayaran.";
    }
}

$("form").addEventListener("submit", async (e) => {
    e.preventDefault();
    const nama = $("nama").value.trim();
    const email = $("email").value.trim();
    const wa = $("wa").value.replace(/[\s-]/g, "");
    const err = $("err");
    const button = $("pay-button");

    if (nama.length < 3) {
        err.textContent = "Isi nama lengkap dulu.";
        $("nama").focus();
        return;
    }
    if (!/^\S+@\S+\.\S+$/.test(email)) {
        err.textContent = "Format email belum benar.";
        $("email").focus();
        return;
    }
    if (!/^(\+62|62|0)8\d{7,12}$/.test(wa)) {
        err.textContent = "Nomor WhatsApp harus diawali 08 atau +62.";
        $("wa").focus();
        return;
    }

    const s = state();
    if (!inventoryLoaded || !currentInventory?.activeTierId || !s.tier) {
        err.textContent = "Tiket untuk sesi ini sedang tidak tersedia. Silakan pilih sesi lain.";
        return;
    }
    err.textContent = "";
    button.disabled = true;
    button.textContent = "Menyiapkan pembayaran...";

    try {
        await loadMidtransConfig();
        const response = await fetch("/api/create-transaction", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ nama, email, wa, sesi: s.sesi, tierId: s.tier.id, qty }),
        });

        const result = await response.json();
        if (!response.ok) throw new Error(result.error || "Transaksi gagal dibuat.");

        activeOrderId = result.orderId;
        $("done-title").textContent = "Menunggu pembayaran";
        $("done-description").textContent = "Pesanan sudah disiapkan. Selesaikan pembayaran terlebih dahulu. Kode tiket dan QR Code belum diterbitkan.";
        $("code").hidden = true;
        $("code").textContent = "";
        $("done-sum").innerHTML = [
            ["Atas nama", nama],
            ["Sesi", s.sesi],
            ["Tiket", s.tier.name + " × " + qty],
            ["Total", rp(s.total)],
        ]
            .map((row) => `<div><dt>${row[0]}</dt><dd></dd></div>`)
            .join("");

        [...$("done-sum").querySelectorAll("dd")].forEach((d, i) => {
            d.textContent = [nama, s.sesi, s.tier.name + " × " + qty, rp(s.total)][i];
        });

        $("pay-note").textContent = "Nomor di atas hanya nomor pesanan. QR Code tiket baru dibuat setelah pembayaran terkonfirmasi.";
        $("payment-status").textContent = "Menunggu pembayaran...";
        $("ticket-results").hidden = true;
        $("ticket-results").innerHTML = "";
        $("order").style.display = "none";
        $("done").classList.add("show");

        window.snap.pay(result.token, {
            onSuccess: () => {
                $("payment-status").textContent = "Pembayaran berhasil diproses. Memverifikasi status...";
                refreshOrderStatus(activeOrderId);
            },
            onPending: () => {
                $("payment-status").textContent = "Pembayaran menunggu penyelesaian.";
                refreshOrderStatus(activeOrderId);
            },
            onError: () => {
                $("payment-status").textContent = "Terjadi kendala saat pembayaran. Silakan periksa status pesanan.";
                refreshOrderStatus(activeOrderId);
            },
            onClose: () => {
                $("payment-status").textContent = "Jendela pembayaran ditutup. Pesanan masih menunggu pembayaran.";
                refreshOrderStatus(activeOrderId);
            },
        });

        clearInterval(statusTimer);
        statusTimer = setInterval(() => refreshOrderStatus(activeOrderId), 5000);
    } catch (error) {
        err.textContent = error.message;
        button.disabled = false;
        button.textContent = "Lanjut ke pembayaran";
    }
});

$("again").onclick = () => {
    clearInterval(statusTimer);
    $("done").classList.remove("show");
    $("order").style.display = "";
    $("payment-status").textContent = "";
    $("pay-note").textContent = "";
    $("ticket-results").hidden = true;
    $("ticket-results").innerHTML = "";
    $("pay-button").disabled = false;
    $("pay-button").textContent = "Lanjut ke pembayaran";
    activeOrderId = null;
    lastStatus = null;
    render();
    loadInventory();
};

render();
loadInventory();
