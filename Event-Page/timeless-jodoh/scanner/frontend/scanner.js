(() => {
  const $ = (id) => document.getElementById(id);
  const loginView = $("login-view");
  const scannerView = $("scanner-view");
  const loginForm = $("login-form");
  const tokenKey = "tj_scanner_token";
  let token = sessionStorage.getItem(tokenKey) || "";
  let qrScanner = null;
  let cameraRunning = false;
  let processing = false;

  async function api(url, options = {}) {
    const response = await fetch(url, {
      ...options,
      headers: {
        "Content-Type": "application/json",
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
        ...(options.headers || {}),
      },
    });
    const data = await response.json().catch(() => ({}));
    if (response.status === 401 && url !== "/api/scanner/login") logout(false);
    if (!response.ok) throw new Error(data.error || "Permintaan tidak dapat diproses.");
    return data;
  }

  function showApp() {
    loginView.hidden = true;
    scannerView.hidden = false;
    loadStats();
  }

  async function loadStats() {
    try {
      const stats = await api("/api/scanner/stats");
      $("stat-total").textContent = stats.total;
      $("stat-used").textContent = stats.checkedIn;
      $("stat-left").textContent = stats.remaining;
    } catch (error) {
      $("scan-error").textContent = error.message;
    }
  }

  function showResult(data, valid) {
    $("result-empty").hidden = true;
    const content = $("result-content");
    content.hidden = false;
    content.classList.toggle("invalid", !valid);
    $("result-icon").textContent = valid ? "✓" : "!";
    $("result-status").textContent = valid ? "TIKET VALID" : (data.code === "ALREADY_USED" ? "SUDAH DIGUNAKAN" : "TIKET TIDAK VALID");
    $("result-title").textContent = valid ? "Check-in berhasil" : (data.code === "ALREADY_USED" ? "Tiket sudah check-in" : "Validasi gagal");
    $("result-name").textContent = data.ticket?.nama || "—";
    $("result-code").textContent = data.ticket?.ticketCode || "—";
    $("result-session").textContent = data.ticket?.sesi || "—";
    $("result-time").textContent = valid ? new Date(data.ticket.checkedInAt).toLocaleString("id-ID") : (data.ticket?.checkedInAt ? new Date(data.ticket.checkedInAt).toLocaleString("id-ID") : "Tidak dapat digunakan");
    $("scan-error").textContent = valid ? data.message : data.error;
    loadStats();
  }

  async function validatePayload(payload) {
    if (processing) return;
    processing = true;
    $("scan-error").textContent = "";
    $("camera-hint").textContent = "Memeriksa tiket...";
    await stopCamera();
    try {
      const response = await fetch("/api/scanner/check-in", {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
        body: JSON.stringify({ payload }),
      });
      const data = await response.json().catch(() => ({}));
      showResult(data, response.ok && data.valid === true);
    } catch (error) {
      showResult({ error: "Tidak dapat terhubung ke server. Periksa koneksi internet." }, false);
    } finally {
      processing = false;
      $("camera-hint").textContent = "Arahkan kamera ke QR Code pada e-ticket";
    }
  }

  async function startCamera() {
    if (cameraRunning) return;
    $("scan-error").textContent = "";
    $("camera-hint").textContent = "Mengaktifkan kamera...";
    $("start-camera").disabled = true;
    try {
      if (!window.Html5Qrcode) throw new Error("Modul scanner gagal dimuat. Periksa koneksi internet lalu muat ulang halaman.");
      if (!qrScanner) qrScanner = new Html5Qrcode("reader", { verbose: false });
      await qrScanner.start(
        { facingMode: "environment" },
        { fps: 10, qrbox: (viewWidth, viewHeight) => {
          const size = Math.floor(Math.min(viewWidth, viewHeight) * 0.72);
          return { width: size, height: size };
        }, aspectRatio: 1.0 },
        (decodedText) => validatePayload(decodedText),
        () => {}
      );
      cameraRunning = true;
      $("stop-camera").disabled = false;
      $("camera-hint").textContent = "Kamera aktif · posisikan QR di dalam bingkai";
    } catch (error) {
      $("scan-error").textContent = error.message || "Tidak dapat mengakses kamera. Izinkan akses kamera pada browser.";
      $("camera-hint").textContent = "Kamera belum aktif";
    } finally {
      $("start-camera").disabled = false;
    }
  }

  async function stopCamera() {
    if (qrScanner && cameraRunning) {
      try { await qrScanner.stop(); } catch (_) {}
      cameraRunning = false;
    }
    $("stop-camera").disabled = true;
    $("start-camera").disabled = false;
  }

  function resetResult() {
    $("result-content").hidden = true;
    $("result-empty").hidden = false;
    $("scan-error").textContent = "";
    $("manual-code").value = "";
  }

  function logout(showLogin = true) {
    stopCamera();
    token = "";
    sessionStorage.removeItem(tokenKey);
    scannerView.hidden = true;
    loginView.hidden = !showLogin;
    if (showLogin) {
      $("password").value = "";
      $("login-error").textContent = "";
    }
  }

  loginForm.addEventListener("submit", async (event) => {
    event.preventDefault();
    $("login-button").disabled = true;
    $("login-error").textContent = "";
    try {
      const data = await api("/api/scanner/login", {
        method: "POST",
        body: JSON.stringify({ password: $("password").value }),
      });
      token = data.token;
      sessionStorage.setItem(tokenKey, token);
      showApp();
    } catch (error) {
      $("login-error").textContent = error.message;
    } finally {
      $("login-button").disabled = false;
    }
  });

  $("toggle-password").addEventListener("click", () => {
    const field = $("password");
    const visible = field.type === "password";
    field.type = visible ? "text" : "password";
    $("toggle-password").textContent = visible ? "SEMBUNYIKAN" : "LIHAT";
  });
  $("start-camera").addEventListener("click", startCamera);
  $("stop-camera").addEventListener("click", stopCamera);
  $("scan-next").addEventListener("click", () => { resetResult(); startCamera(); });
  $("logout").addEventListener("click", () => logout());

  $("manual-form").addEventListener("submit", (event) => {
    event.preventDefault();
    const value = $("manual-code").value.trim();
    if (!value) {
      $("scan-error").textContent = "Masukkan isi QR Code terlebih dahulu.";
      return;
    }
    validatePayload(value);
  });

  if (token) showApp();
})();
