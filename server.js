// ====================== IMPORT ======================
const express = require("express");
const path = require("path");
const bodyParser = require("body-parser");
const mysql = require("mysql2/promise");
const mqtt = require("mqtt");
const session = require("express-session");
const multer = require("multer");
const bcrypt = require("bcryptjs");
const fs = require("fs");
const http = require("http");
const socketIo = require("socket.io");

// Import SerialPort dengan penanganan error yang lebih baik
let SerialPort, ReadlineParser;
try {
  const serialport = require("serialport");
  SerialPort = serialport.SerialPort;
  ReadlineParser = require("@serialport/parser-readline").ReadlineParser;
  console.log("✅ SerialPort library loaded successfully");
} catch (err) {
  console.warn("⚠️ SerialPort library not available. RFID hardware will be disabled.");
  console.warn("   To enable RFID, run: npm install serialport @serialport/parser-readline");
}

const app = express();
const PORT = 3000;

// ====================== BUAT HTTP SERVER ======================
const server = http.createServer(app);
const io = socketIo(server, {
  cors: {
    origin: "*",
    methods: ["GET", "POST"]
  }
});

// ====================== MIDDLEWARE ======================
app.use(bodyParser.urlencoded({ extended: true, limit: '50mb' }));
app.use(express.json({ limit: '50mb' }));
app.use(express.static(path.join(__dirname)));
app.use("/uploads", express.static("uploads"));

// PERBAIKI SESSION CONFIG
app.use(
  session({
    secret: "smart-saga-secret",
    resave: true,
    saveUninitialized: true,
    rolling: true,
    cookie: { 
      secure: false,
      maxAge: 24 * 60 * 60 * 1000,
      httpOnly: true,
      sameSite: 'lax'
    },
    name: 'smart-saga.sid'
  })
);

// ====================== DATABASE CONFIG ======================
const dbConfig = {
  host: "localhost",
  user: "root",
  password: "",
  database: "smart_saga",
};

// ====================== HELPER DB ======================
async function getDB() {
  return await mysql.createConnection(dbConfig);
}

// ====================== MIDDLEWARE AUTH ======================
const isAuthenticated = (req, res, next) => {
  if (req.session.user) {
    return next();
  }
  res.redirect("/loginadminguru.html");
};

const isAdmin = (req, res, next) => {
  if (req.session.user && req.session.user.role === "admin") {
    return next();
  }
  res.redirect("/loginadminguru.html");
};

const isGuru = (req, res, next) => {
  if (req.session.user && req.session.user.role === "guru") {
    return next();
  }
  res.redirect("/loginadminguru.html");
};

// ====================== MULTER CONFIGURATION ======================
const storage = multer.diskStorage({
  destination: function (req, file, cb) {
    const uploadDir = path.join(__dirname, 'uploads');
    if (!fs.existsSync(uploadDir)) {
      fs.mkdirSync(uploadDir, { recursive: true });
    }
    cb(null, uploadDir);
  },
  filename: function (req, file, cb) {
    const uniqueSuffix = Date.now() + '-' + Math.round(Math.random() * 1E9);
    const ext = path.extname(file.originalname);
    cb(null, 'bukti-' + uniqueSuffix + ext);
  }
});

const fileFilter = (req, file, cb) => {
  if (file.mimetype.startsWith('image/')) {
    cb(null, true);
  } else {
    cb(new Error('Hanya file gambar yang diperbolehkan!'), false);
  }
};

const upload = multer({ 
  storage: storage,
  limits: { fileSize: 2 * 1024 * 1024 },
  fileFilter: fileFilter
});

// ====================== MIDDLEWARE LOGGING ======================
app.use((req, res, next) => {
  console.log(`[${new Date().toISOString()}] ${req.method} ${req.url}`);
  next();
});

// ====================== RFID CONFIGURATION ======================
let rfidPort = null;
let lastRFID = null;
let lastRFIDTime = 0;

// Konfigurasi RFID - Ganti dengan port COM yang sesuai jika menggunakan RFID reader (contoh: 'COM3')
// Jika tidak menggunakan hardware, biarkan null (sistem tetap jalan via MQTT dan simulasi)
const RFID_PORT = null; // Set ke null untuk menonaktifkan RFID hardware
const RFID_BAUDRATE = 9600;

// Fungsi untuk membersihkan UID dari berbagai format
function cleanRFIDUID(rawUID) {
  if (!rawUID) return null;
  
  let uid = rawUID.toString().trim();
  
  // Coba parse jika JSON
  try {
    const parsed = JSON.parse(uid);
    uid = parsed.rf_id || parsed.uid || parsed.card_uid || uid;
  } catch (e) {
    // Bukan JSON, lanjutkan
  }
  
  // Format: 0xAA 0xB6 0x89 0x19 -> menjadi AAB68919
  const hexMatches = uid.match(/0x[0-9A-Fa-f]{2}/g);
  if (hexMatches && hexMatches.length > 0) {
    uid = hexMatches.map(h => h.replace('0x', '')).join('');
  } else {
    // Hapus karakter non-hex
    uid = uid.replace(/[^0-9A-Fa-f]/g, '');
  }
  
  return uid.toUpperCase();
}

function initRFID() {
  // Cek apakah SerialPort tersedia
  if (!SerialPort) {
    console.log('⚠️ SerialPort library tidak tersedia. RFID hardware dinonaktifkan.');
    console.log('💡 Untuk testing RFID tanpa hardware, gunakan endpoint /api/simulate-rfid');
    return;
  }
  
  // Cek apakah RFID_PORT dikonfigurasi
  if (!RFID_PORT) {
    console.log('⚠️ RFID_PORT tidak dikonfigurasi. RFID hardware dinonaktifkan.');
    console.log('💡 Untuk mengaktifkan RFID hardware, set RFID_PORT di server.js (contoh: "COM3")');
    console.log('💡 Untuk testing RFID tanpa hardware, gunakan endpoint /api/simulate-rfid');
    console.log('✅ Sistem tetap berjalan dengan MQTT dan endpoint simulasi!');
    return;
  }

  try {
    // Validasi format port COM untuk Windows
    const portPattern = /^COM\d+$/i;
    if (!portPattern.test(RFID_PORT)) {
      console.error(`❌ Format port tidak valid: ${RFID_PORT}. Gunakan format seperti COM3, COM4, dll.`);
      return;
    }

    console.log(`🔌 Mencoba koneksi ke RFID Reader pada port ${RFID_PORT}...`);
    
    rfidPort = new SerialPort(RFID_PORT, { 
      baudRate: RFID_BAUDRATE,
      autoOpen: false
    });
    
    const parser = rfidPort.pipe(new ReadlineParser({ delimiter: '\r\n' }));
    
    rfidPort.open((err) => {
      if (err) {
        console.error('❌ Gagal membuka port RFID:', err.message);
        console.log('💡 Tips:');
        console.log('   1. Pastikan RFID reader terhubung ke USB');
        console.log('   2. Cek port COM di Device Manager');
        console.log('   3. Pastikan tidak ada aplikasi lain yang menggunakan port yang sama');
        console.log(`   4. Port yang dicoba: ${RFID_PORT}`);
        rfidPort = null;
        return;
      }
      console.log(`✅ RFID Reader connected on ${RFID_PORT}`);
    });
    
    parser.on('data', (data) => {
      const rawUID = data.toString().trim();
      console.log('🔖 RFID Data RAW:', rawUID);
      
      const cleanUID = cleanRFIDUID(rawUID);
      console.log('🔍 Cleaned UID:', cleanUID);
      
      if (cleanUID && cleanUID.length >= 4) {
        console.log('✅ Valid UID detected:', cleanUID);
        
        const now = Date.now();
        if (lastRFID === cleanUID && (now - lastRFIDTime) < 2000) {
          console.log('⏱️ Duplicate RFID ignored');
          return;
        }
        
        lastRFID = cleanUID;
        lastRFIDTime = now;
        
        io.emit('rfid-tap', { 
          uid: cleanUID,
          raw: rawUID,
          timestamp: new Date().toISOString()
        });
        
        processRFIDAttendance(cleanUID, rawUID);
      } else {
        console.log('⚠️ Invalid UID format:', rawUID);
      }
    });
    
    rfidPort.on('error', (err) => {
      console.error('❌ RFID Port Error:', err.message);
      rfidPort = null;
    });
    
  } catch (error) {
    console.error('❌ RFID Init Error:', error.message);
    rfidPort = null;
  }
}

// ====================== FUNGSI ABSENSI HARIAN ======================

// Buat tabel absensi harian jika belum ada
async function createAbsensiTable() {
  try {
    const db = await getDB();
    await db.execute(`
      CREATE TABLE IF NOT EXISTS absensi_harian (
        id INT AUTO_INCREMENT PRIMARY KEY,
        nis VARCHAR(20) NOT NULL,
        tanggal DATE NOT NULL,
        status ENUM('hadir', 'izin', 'sakit', 'alpha') DEFAULT 'alpha',
        waktu_absen TIME,
        card_uid VARCHAR(100),
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
        UNIQUE KEY unique_absensi (nis, tanggal),
        INDEX idx_nis (nis),
        INDEX idx_tanggal (tanggal),
        INDEX idx_status (status)
      )
    `);
    console.log('✅ Tabel absensi_harian siap');
    await db.end();
  } catch (err) {
    console.error('❌ Gagal membuat tabel absensi_harian:', err.message);
  }
}

// Catat absensi saat RFID tap
async function catatAbsensi(nis, card_uid, status = 'hadir') {
  try {
    const db = await getDB();
    const today = new Date().toISOString().split('T')[0];
    const now = new Date();
    const waktu_absen = now.toTimeString().split(' ')[0];
    
    // Cek apakah sudah absen hari ini
    const [existing] = await db.execute(
      "SELECT id, status FROM absensi_harian WHERE nis = ? AND tanggal = ?",
      [nis, today]
    );
    
    if (existing.length > 0) {
      // Update absensi yang sudah ada (ubah dari alpha menjadi hadir)
      await db.execute(
        "UPDATE absensi_harian SET status = ?, waktu_absen = ?, card_uid = ?, updated_at = NOW() WHERE nis = ? AND tanggal = ?",
        [status, waktu_absen, card_uid, nis, today]
      );
      console.log(`✅ Absensi updated: ${nis} - ${status} pada ${waktu_absen}`);
    } else {
      // Insert absensi baru
      await db.execute(
        "INSERT INTO absensi_harian (nis, tanggal, status, waktu_absen, card_uid) VALUES (?, ?, ?, ?, ?)",
        [nis, today, status, waktu_absen, card_uid]
      );
      console.log(`✅ Absensi created: ${nis} - ${status} pada ${waktu_absen}`);
    }
    
    await db.end();
    return true;
    
  } catch (err) {
    console.error('❌ Catat absensi error:', err);
    return false;
  }
}

// Generate absensi alpha untuk semua siswa di awal hari
async function generateAbsensiAlpha() {
  try {
    const db = await getDB();
    const today = new Date().toISOString().split('T')[0];
    
    // Cek apakah tabel absensi_harian ada
    const [tables] = await db.execute("SHOW TABLES LIKE 'absensi_harian'");
    if (tables.length === 0) {
      await createAbsensiTable();
    }
    
    // Cek apakah sudah ada absensi hari ini
    const [existing] = await db.execute(
      "SELECT COUNT(*) as count FROM absensi_harian WHERE tanggal = ?",
      [today]
    );
    
    if (existing[0].count > 0) {
      console.log(`📅 Absensi untuk tanggal ${today} sudah ada, skip generate alpha`);
      await db.end();
      return;
    }
    
    // Ambil semua siswa aktif dari data_mapping
    const [siswa] = await db.execute(
      "SELECT nis, nama FROM data_mapping WHERE status = 'Aktif'"
    );
    
    if (siswa.length === 0) {
      console.log('⚠️ Tidak ada siswa aktif');
      await db.end();
      return;
    }
    
    // Insert alpha untuk semua siswa
    let inserted = 0;
    for (const s of siswa) {
      await db.execute(
        "INSERT IGNORE INTO absensi_harian (nis, tanggal, status) VALUES (?, ?, 'alpha')",
        [s.nis, today]
      );
      inserted++;
    }
    
    console.log(`✅ Generate alpha untuk ${inserted} siswa pada tanggal ${today}`);
    await db.end();
    
  } catch (err) {
    console.error('❌ Generate alpha error:', err);
  }
}

// Jadwalkan generate alpha setiap hari jam 00:00
function scheduleDailyAlpha() {
  const now = new Date();
  const night = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 0, 0, 1);
  const msToMidnight = night.getTime() - now.getTime();
  
  if (msToMidnight < 0) {
    setTimeout(scheduleDailyAlpha, 24 * 60 * 60 * 1000);
    return;
  }
  
  setTimeout(async () => {
    await generateAbsensiAlpha();
    scheduleDailyAlpha();
  }, msToMidnight);
}

async function processRFIDAttendance(uid, rawUID = null) {
  try {
    console.log('📝 Processing RFID for attendance:', uid);
    
    // Bersihkan UID
    let cleanUID = uid;
    let originalFormat = uid;
    
    if (rawUID) {
      originalFormat = rawUID;
      cleanUID = cleanRFIDUID(rawUID);
    } else {
      cleanUID = cleanRFIDUID(uid);
    }
    
    console.log('🔍 Searching for UID:');
    console.log('   Cleaned:', cleanUID);
    console.log('   Original:', originalFormat);
    
    if (!cleanUID || cleanUID.length < 4) {
      console.log('⚠️ UID terlalu pendek:', cleanUID);
      io.emit('rfid-error', {
        success: false,
        error: 'UID tidak valid',
        uid: uid
      });
      return;
    }
    
    const db = await getDB();
    
    // Cek apakah tabel data_mapping ada
    const [tables] = await db.execute("SHOW TABLES LIKE 'data_mapping'");
    
    if (tables.length === 0) {
      console.log('⚠️ Tabel data_mapping belum ada, membuat tabel dengan struktur baru...');
      await db.execute(`
        CREATE TABLE IF NOT EXISTS data_mapping (
          id INT AUTO_INCREMENT PRIMARY KEY,
          card_uid VARCHAR(100) NOT NULL UNIQUE,
          nis VARCHAR(50) NOT NULL,
          nama VARCHAR(100) NOT NULL,
          kelas VARCHAR(50) NOT NULL,
          status ENUM('Aktif', 'Tidak Aktif') DEFAULT 'Aktif',
          created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
          updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
          INDEX idx_card_uid (card_uid),
          INDEX idx_nis (nis)
        )
      `);
      console.log('✅ Tabel data_mapping berhasil dibuat');
    }
    
    // Cek apakah tabel absensi_harian ada
    const [absensiTables] = await db.execute("SHOW TABLES LIKE 'absensi_harian'");
    if (absensiTables.length === 0) {
      await createAbsensiTable();
    }
    
    // QUERY: Langsung ambil dari data_mapping
    const [rows] = await db.execute(`
      SELECT 
        id,
        card_uid,
        nis,
        nama,
        kelas,
        status
      FROM data_mapping
      WHERE 
        card_uid = ? 
        OR card_uid = ?
        OR card_uid = ?
        OR card_uid = ?
        OR REPLACE(REPLACE(card_uid, '0x', ''), ' ', '') = ?
        OR REPLACE(REPLACE(LOWER(card_uid), '0x', ''), ' ', '') = ?
        OR card_uid LIKE ?
        OR card_uid LIKE ?
      LIMIT 1
    `, [
      cleanUID,
      originalFormat,
      cleanUID.toLowerCase(),
      originalFormat.toLowerCase(),
      cleanUID,
      cleanUID.toLowerCase(),
      `%${cleanUID}%`,
      `%${originalFormat}%`
    ]);
    
    if (rows.length > 0) {
      const siswa = rows[0];
      console.log(`✅ RFID terdaftar untuk: ${siswa.nama} (${siswa.nis}) - Kelas: ${siswa.kelas}`);
      
      const now = new Date();
      
      // CATAT ABSENSI - Ubah dari alpha menjadi hadir
      const absensiResult = await catatAbsensi(siswa.nis, cleanUID, 'hadir');
      
      if (absensiResult) {
        console.log(`✅ Absensi berhasil dicatat untuk ${siswa.nama}`);
        io.emit('absensi-success', {
          success: true,
          siswa: {
            nis: siswa.nis,
            nama: siswa.nama,
            kelas: siswa.kelas
          },
          status: 'hadir',
          waktu: now.toLocaleTimeString('id-ID'),
          timestamp: now.toISOString()
        });
      }
      
      // Emit ke semua client yang terhubung
      io.emit('rfid-registered', {
        success: true,
        uid: cleanUID,
        siswa: {
          id: siswa.id,
          nis: siswa.nis,
          nama: siswa.nama,
          kelas: siswa.kelas
        },
        timestamp: now.toISOString()
      });
      
    } else {
      console.log(`❌ RFID tidak terdaftar: ${cleanUID}`);
      
      // Tampilkan contoh data mapping yang ada untuk debugging
      const debugDb = await getDB();
      const [sampleMappings] = await debugDb.execute("SELECT card_uid, nama FROM data_mapping LIMIT 3");
      if (sampleMappings.length > 0) {
        console.log('   Contoh data di database:', sampleMappings.map(m => ({ card_uid: m.card_uid, nama: m.nama })));
      } else {
        console.log('   Database masih kosong. Silakan daftarkan kartu terlebih dahulu.');
      }
      await debugDb.end();
      
      io.emit('rfid-unregistered', {
        success: false,
        uid: cleanUID,
        message: 'Kartu tidak terdaftar',
        raw: rawUID || uid
      });
    }
    
    await db.end();
    
  } catch (err) {
    console.error('❌ Process RFID Attendance Error:', err.message);
    io.emit('rfid-error', {
      success: false,
      error: err.message,
      uid: uid
    });
  }
}

// ====================== SOCKET.IO CONNECTION ======================
io.on('connection', (socket) => {
  console.log('🔌 Client connected:', socket.id);
  
  socket.on('disconnect', () => {
    console.log('🔌 Client disconnected:', socket.id);
  });
  
  socket.on('check-rfid-status', () => {
    socket.emit('rfid-status', {
      connected: rfidPort && rfidPort.isOpen,
      port: RFID_PORT,
      hardwareEnabled: !!RFID_PORT && !!SerialPort,
      mqttEnabled: true,
      simulationEnabled: true
    });
  });
  
  socket.on('simulate-rfid-tap', (data) => {
    console.log('🔨 Simulate RFID tap:', data.uid);
    processRFIDAttendance(data.uid);
    io.emit('rfid-tap', { 
      uid: data.uid,
      timestamp: new Date().toISOString(),
      simulated: true
    });
  });
});

// ====================== API RFID ======================
app.get("/api/rfid-mapping", isAuthenticated, async (req, res) => {
  try {
    const db = await getDB();
    const [tables] = await db.execute("SHOW TABLES LIKE 'data_mapping'");
    if (tables.length === 0) {
      await db.end();
      return res.json([]);
    }
    
    const [rows] = await db.execute(`
      SELECT id, card_uid, nis, nama, kelas, status, created_at, updated_at
      FROM data_mapping
      ORDER BY kelas, nama
    `);
    await db.end();
    
    res.json(rows);
  } catch (err) {
    console.error("GET RFID MAPPING ERROR:", err);
    res.status(500).json({ error: err.message });
  }
});

app.post("/api/rfid-mapping", isAdmin, async (req, res) => {
  try {
    const { card_uid, nis, nama, kelas } = req.body;
    
    if (!card_uid || !nis || !nama || !kelas) {
      return res.status(400).json({ error: "Card UID, NIS, Nama, dan Kelas harus diisi" });
    }
    
    const db = await getDB();
    
    const [existing] = await db.execute("SELECT id FROM data_mapping WHERE card_uid = ?", [card_uid]);
    if (existing.length > 0) {
      await db.end();
      return res.status(400).json({ error: "Card UID sudah terdaftar" });
    }
    
    const [existingNis] = await db.execute("SELECT id FROM data_mapping WHERE nis = ?", [nis]);
    if (existingNis.length > 0) {
      await db.end();
      return res.status(400).json({ error: "NIS sudah terdaftar pada kartu lain" });
    }
    
    const [result] = await db.execute(
      "INSERT INTO data_mapping (card_uid, nis, nama, kelas, status) VALUES (?, ?, ?, ?, 'Aktif')",
      [card_uid, nis, nama, kelas]
    );
    
    await db.end();
    
    res.json({ 
      success: true, 
      message: "RFID berhasil dipasangkan",
      id: result.insertId
    });
    
  } catch (err) {
    console.error("POST RFID MAPPING ERROR:", err);
    res.status(500).json({ error: err.message });
  }
});

app.put("/api/rfid-mapping/:id", isAdmin, async (req, res) => {
  try {
    const { id } = req.params;
    const { card_uid, nis, nama, kelas, status } = req.body;
    
    if (!card_uid || !nis || !nama || !kelas) {
      return res.status(400).json({ error: "Card UID, NIS, Nama, dan Kelas harus diisi" });
    }
    
    const db = await getDB();
    
    const [existing] = await db.execute("SELECT id FROM data_mapping WHERE card_uid = ? AND id != ?", [card_uid, id]);
    if (existing.length > 0) {
      await db.end();
      return res.status(400).json({ error: "Card UID sudah digunakan" });
    }
    
    const [existingNis] = await db.execute("SELECT id FROM data_mapping WHERE nis = ? AND id != ?", [nis, id]);
    if (existingNis.length > 0) {
      await db.end();
      return res.status(400).json({ error: "NIS sudah terdaftar pada kartu lain" });
    }
    
    const [result] = await db.execute(
      "UPDATE data_mapping SET card_uid = ?, nis = ?, nama = ?, kelas = ?, status = ? WHERE id = ?",
      [card_uid, nis, nama, kelas, status || 'Aktif', id]
    );
    
    await db.end();
    
    if (result.affectedRows === 0) {
      return res.status(404).json({ error: "Mapping tidak ditemukan" });
    }
    
    res.json({ success: true, message: "RFID berhasil diupdate" });
    
  } catch (err) {
    console.error("PUT RFID MAPPING ERROR:", err);
    res.status(500).json({ error: err.message });
  }
});

app.delete("/api/rfid-mapping/:id", isAdmin, async (req, res) => {
  try {
    const { id } = req.params;
    const db = await getDB();
    
    const [result] = await db.execute("DELETE FROM data_mapping WHERE id = ?", [id]);
    await db.end();
    
    if (result.affectedRows === 0) {
      return res.status(404).json({ error: "Mapping tidak ditemukan" });
    }
    
    res.json({ success: true, message: "RFID berhasil dihapus" });
    
  } catch (err) {
    console.error("DELETE RFID MAPPING ERROR:", err);
    res.status(500).json({ error: err.message });
  }
});

app.post("/api/check-rfid", isAuthenticated, async (req, res) => {
  try {
    const { uid } = req.body;
    
    if (!uid) {
      return res.status(400).json({ error: "UID diperlukan" });
    }
    
    // Bersihkan UID
    let cleanUID = uid;
    let originalFormat = uid;
    
    if (typeof uid === 'string') {
      originalFormat = uid;
      const hexMatches = uid.match(/0x[0-9A-Fa-f]{2}/g);
      if (hexMatches && hexMatches.length > 0) {
        cleanUID = hexMatches.map(h => h.replace('0x', '')).join('');
      } else {
        cleanUID = uid.replace(/[^0-9A-Fa-f]/g, '').toUpperCase();
      }
    }
    
    console.log('🔍 Checking RFID:', uid, '-> Cleaned:', cleanUID);
    
    const db = await getDB();
    
    const [tables] = await db.execute("SHOW TABLES LIKE 'data_mapping'");
    if (tables.length === 0) {
      await db.end();
      return res.json({ 
        success: true,
        registered: false,
        message: "Belum ada kartu yang terdaftar" 
      });
    }
    
    // QUERY: Langsung ambil dari data_mapping
    const [rows] = await db.execute(`
      SELECT 
        id,
        card_uid,
        nis,
        nama,
        kelas,
        status
      FROM data_mapping
      WHERE 
        card_uid = ? 
        OR card_uid = ?
        OR card_uid = ?
        OR card_uid = ?
        OR REPLACE(REPLACE(card_uid, '0x', ''), ' ', '') = ?
        OR REPLACE(REPLACE(LOWER(card_uid), '0x', ''), ' ', '') = ?
        OR card_uid LIKE ?
        OR card_uid LIKE ?
      LIMIT 1
    `, [
      cleanUID,
      originalFormat,
      cleanUID.toLowerCase(),
      originalFormat.toLowerCase(),
      cleanUID,
      cleanUID.toLowerCase(),
      `%${cleanUID}%`,
      `%${originalFormat}%`
    ]);
    
    await db.end();
    
    if (rows.length > 0) {
      res.json({ 
        success: true, 
        registered: true,
        siswa: {
          id: rows[0].id,
          nis: rows[0].nis,
          nama: rows[0].nama,
          kelas: rows[0].kelas,
          status: rows[0].status
        }
      });
    } else {
      res.json({ 
        success: true, 
        registered: false,
        message: "Kartu tidak terdaftar"
      });
    }
    
  } catch (err) {
    console.error("CHECK RFID ERROR:", err);
    res.status(500).json({ error: err.message });
  }
});

app.get("/api/rfid-status", isAuthenticated, (req, res) => {
  res.json({
    connected: rfidPort && rfidPort.isOpen,
    port: RFID_PORT,
    baudrate: RFID_BAUDRATE,
    hardwareEnabled: !!RFID_PORT && !!SerialPort,
    libraryAvailable: !!SerialPort,
    mqttEnabled: true,
    simulationEnabled: true
  });
});

// Endpoint untuk simulasi RFID (testing tanpa hardware)
app.post("/api/simulate-rfid", isAuthenticated, (req, res) => {
  const { uid } = req.body;
  
  if (!uid) {
    return res.status(400).json({ error: "UID diperlukan untuk simulasi" });
  }
  
  console.log('🔨 [SIMULASI] RFID tap:', uid);
  
  // Bersihkan UID
  let cleanUID = uid;
  const hexMatches = uid.match(/0x[0-9A-Fa-f]{2}/g);
  if (hexMatches && hexMatches.length > 0) {
    cleanUID = hexMatches.map(h => h.replace('0x', '')).join('');
  } else {
    cleanUID = uid.replace(/[^0-9A-Fa-f]/g, '').toUpperCase();
  }
  
  // Emit event ke semua client
  io.emit('rfid-tap', { 
    uid: cleanUID,
    raw: uid,
    timestamp: new Date().toISOString(),
    simulated: true
  });
  
  // Proses attendance
  processRFIDAttendance(cleanUID, uid);
  
  res.json({ 
    success: true, 
    message: `Simulasi RFID dengan UID ${uid} berhasil dikirim`,
    cleaned_uid: cleanUID,
    simulated: true
  });
});

// ====================== API REKAP UNTUK GURU DAN ADMIN ======================
// API untuk mendapatkan daftar kelas unik dari data_mapping
app.get("/api/kelas-list", isAuthenticated, async (req, res) => {
  try {
    const db = await getDB();
    
    const [tables] = await db.execute("SHOW TABLES LIKE 'data_mapping'");
    if (tables.length === 0) {
      await db.end();
      return res.json([]);
    }
    
    const [rows] = await db.execute(`
      SELECT DISTINCT kelas 
      FROM data_mapping 
      WHERE kelas IS NOT NULL AND kelas != '' AND status = 'Aktif'
      ORDER BY kelas
    `);
    
    await db.end();
    res.json(rows);
    
  } catch (err) {
    console.error("GET KELAS LIST ERROR:", err);
    res.status(500).json({ error: err.message });
  }
});

// API REKAP UTAMA - Mengambil data rekap kehadiran dari absensi_harian
app.get("/api/rekap", isAuthenticated, async (req, res) => {
  try {
    const { kelas, search, start_date, end_date } = req.query;
    
    // Default periode: bulan berjalan
    const today = new Date();
    const startDate = start_date || new Date(today.getFullYear(), today.getMonth(), 1).toISOString().split('T')[0];
    const endDate = end_date || today.toISOString().split('T')[0];
    
    const db = await getDB();
    
    // Cek apakah tabel data_mapping ada
    const [tables] = await db.execute("SHOW TABLES LIKE 'data_mapping'");
    if (tables.length === 0) {
      await db.end();
      return res.json([]);
    }
    
    // Cek apakah tabel absensi_harian ada, jika belum buat
    const [absensiTables] = await db.execute("SHOW TABLES LIKE 'absensi_harian'");
    if (absensiTables.length === 0) {
      await createAbsensiTable();
    }
    
    let query = `
      SELECT 
        dm.nis,
        dm.nama AS nama_siswa,
        dm.kelas,
        COALESCE(ah.hadir, 0) AS hadir,
        COALESCE(ah.izin, 0) AS izin,
        COALESCE(ah.sakit, 0) AS sakit,
        COALESCE(ah.alpha, 0) AS alpha,
        COALESCE(ah.persentase, 0) AS persentase,
        CASE 
          WHEN COALESCE(ah.persentase, 0) >= 95 THEN 'Teladan'
          WHEN COALESCE(ah.persentase, 0) >= 85 THEN 'Baik'
          WHEN COALESCE(ah.persentase, 0) >= 75 THEN 'Cukup'
          WHEN COALESCE(ah.persentase, 0) > 0 THEN 'Kurang'
          ELSE 'Baru'
        END AS status
      FROM data_mapping dm
      LEFT JOIN (
        SELECT 
          nis,
          SUM(CASE WHEN status = 'hadir' THEN 1 ELSE 0 END) as hadir,
          SUM(CASE WHEN status = 'izin' THEN 1 ELSE 0 END) as izin,
          SUM(CASE WHEN status = 'sakit' THEN 1 ELSE 0 END) as sakit,
          SUM(CASE WHEN status = 'alpha' THEN 1 ELSE 0 END) as alpha,
          COUNT(*) as total,
          ROUND((SUM(CASE WHEN status = 'hadir' THEN 1 ELSE 0 END) / COUNT(*)) * 100, 2) as persentase
        FROM absensi_harian
        WHERE tanggal BETWEEN ? AND ?
        GROUP BY nis
      ) ah ON dm.nis = ah.nis
      WHERE dm.status = 'Aktif'
    `;
    
    const params = [startDate, endDate];
    
    if (kelas && kelas !== '') {
      query += ` AND dm.kelas = ?`;
      params.push(kelas);
    }
    
    if (search && search !== '') {
      query += ` AND (dm.nis LIKE ? OR dm.nama LIKE ?)`;
      params.push(`%${search}%`, `%${search}%`);
    }
    
    query += ` ORDER BY dm.kelas, dm.nama`;
    
    const [rows] = await db.execute(query, params);
    await db.end();
    
    // Tambahkan nomor urut
    const result = rows.map((row, index) => ({
      no: index + 1,
      nis: row.nis,
      nama_siswa: row.nama_siswa,
      kelas: row.kelas,
      hadir: row.hadir,
      izin: row.izin,
      sakit: row.sakit,
      alpha: row.alpha,
      persentase: row.persentase,
      status: row.status
    }));
    
    res.json(result);
    
  } catch (err) {
    console.error("GET REKAP ERROR:", err);
    res.status(500).json({ error: err.message });
  }
});

// API untuk mendapatkan statistik rekap (jumlah siswa per kelas)
app.get("/api/rekap/statistik", isAuthenticated, async (req, res) => {
  try {
    const db = await getDB();
    
    const [tables] = await db.execute("SHOW TABLES LIKE 'data_mapping'");
    if (tables.length === 0) {
      await db.end();
      return res.json([]);
    }
    
    const [rows] = await db.execute(`
      SELECT 
        kelas,
        COUNT(*) as jumlah_siswa
      FROM data_mapping
      WHERE kelas IS NOT NULL AND kelas != '' AND status = 'Aktif'
      GROUP BY kelas
      ORDER BY kelas
    `);
    
    await db.end();
    res.json(rows);
    
  } catch (err) {
    console.error("GET REKAP STATISTIK ERROR:", err);
    res.status(500).json({ error: err.message });
  }
});

// API untuk mendapatkan status absensi hari ini
app.get("/api/status-hari-ini", isAuthenticated, async (req, res) => {
  try {
    const db = await getDB();
    const today = new Date().toISOString().split('T')[0];
    
    // Cek tabel absensi_harian
    const [absensiTables] = await db.execute("SHOW TABLES LIKE 'absensi_harian'");
    if (absensiTables.length === 0) {
      await db.end();
      return res.json({
        tanggal: today,
        total_siswa: 0,
        hadir: 0,
        alpha: 0,
        persentase: 0
      });
    }
    
    const [hadir] = await db.execute(
      "SELECT COUNT(*) as count FROM absensi_harian WHERE tanggal = ? AND status = 'hadir'",
      [today]
    );
    
    const [alpha] = await db.execute(
      "SELECT COUNT(*) as count FROM absensi_harian WHERE tanggal = ? AND status = 'alpha'",
      [today]
    );
    
    const [total] = await db.execute(
      "SELECT COUNT(*) as count FROM data_mapping WHERE status = 'Aktif'"
    );
    
    await db.end();
    
    res.json({
      tanggal: today,
      total_siswa: total[0].count,
      hadir: hadir[0].count,
      alpha: alpha[0].count,
      persentase: total[0].count > 0 ? (hadir[0].count / total[0].count) * 100 : 0
    });
    
  } catch (err) {
    console.error("GET STATUS HARI INI ERROR:", err);
    res.status(500).json({ error: err.message });
  }
});

// API untuk manual absen (jika diperlukan)
app.post("/api/absen", isGuru, async (req, res) => {
  try {
    const { nis, status } = req.body;
    
    if (!nis || !status) {
      return res.status(400).json({ error: "NIS dan status diperlukan" });
    }
    
    if (!['hadir', 'izin', 'sakit'].includes(status)) {
      return res.status(400).json({ error: "Status tidak valid" });
    }
    
    const result = await catatAbsensi(nis, null, status);
    
    if (result) {
      res.json({ success: true, message: `Absensi ${status} berhasil dicatat` });
    } else {
      res.status(500).json({ error: "Gagal mencatat absensi" });
    }
    
  } catch (err) {
    console.error("MANUAL ABSEN ERROR:", err);
    res.status(500).json({ error: err.message });
  }
});

// API export rekap ke CSV
app.get("/api/rekap/export", isAuthenticated, async (req, res) => {
  try {
    const { kelas, start_date, end_date } = req.query;
    
    const today = new Date();
    const startDate = start_date || new Date(today.getFullYear(), today.getMonth(), 1).toISOString().split('T')[0];
    const endDate = end_date || today.toISOString().split('T')[0];
    
    const db = await getDB();
    
    const [tables] = await db.execute("SHOW TABLES LIKE 'data_mapping'");
    if (tables.length === 0) {
      await db.end();
      return res.status(404).json({ error: "Data tidak ditemukan" });
    }
    
    let query = `
      SELECT 
        dm.nis,
        dm.nama AS nama_siswa,
        dm.kelas,
        COALESCE(ah.hadir, 0) AS hadir,
        COALESCE(ah.izin, 0) AS izin,
        COALESCE(ah.sakit, 0) AS sakit,
        COALESCE(ah.alpha, 0) AS alpha,
        COALESCE(ah.persentase, 0) AS persentase,
        CASE 
          WHEN COALESCE(ah.persentase, 0) >= 95 THEN 'Teladan'
          WHEN COALESCE(ah.persentase, 0) >= 85 THEN 'Baik'
          WHEN COALESCE(ah.persentase, 0) >= 75 THEN 'Cukup'
          WHEN COALESCE(ah.persentase, 0) > 0 THEN 'Kurang'
          ELSE 'Baru'
        END AS status
      FROM data_mapping dm
      LEFT JOIN (
        SELECT 
          nis,
          SUM(CASE WHEN status = 'hadir' THEN 1 ELSE 0 END) as hadir,
          SUM(CASE WHEN status = 'izin' THEN 1 ELSE 0 END) as izin,
          SUM(CASE WHEN status = 'sakit' THEN 1 ELSE 0 END) as sakit,
          SUM(CASE WHEN status = 'alpha' THEN 1 ELSE 0 END) as alpha,
          ROUND((SUM(CASE WHEN status = 'hadir' THEN 1 ELSE 0 END) / COUNT(*)) * 100, 2) as persentase
        FROM absensi_harian
        WHERE tanggal BETWEEN ? AND ?
        GROUP BY nis
      ) ah ON dm.nis = ah.nis
      WHERE dm.status = 'Aktif'
    `;
    
    const params = [startDate, endDate];
    
    if (kelas && kelas !== '') {
      query += ` AND dm.kelas = ?`;
      params.push(kelas);
    }
    
    query += ` ORDER BY dm.kelas, dm.nama`;
    
    const [rows] = await db.execute(query, params);
    await db.end();
    
    // Buat CSV
    let csv = "NIS,Nama Siswa,Kelas,Hadir,Izin,Sakit,Alpha,Persentase,Status\n";
    rows.forEach(row => {
      csv += `"${row.nis}","${row.nama_siswa}","${row.kelas}",${row.hadir},${row.izin},${row.sakit},${row.alpha},${row.persentase}%,${row.status}\n`;
    });
    
    res.setHeader("Content-Type", "text/csv");
    res.setHeader("Content-Disposition", `attachment; filename=rekap_kehadiran_${kelas || 'semua'}_${startDate}_${endDate}.csv`);
    res.send(csv);
    
  } catch (err) {
    console.error("EXPORT REKAP ERROR:", err);
    res.status(500).json({ error: err.message });
  }
});

// ====================== SERVE STATIC FILES ======================
app.get("/loginadminguru.html", (req, res) => {
  const filePath = path.join(__dirname, "public", "loginadminguru.html");
  if (fs.existsSync(filePath)) {
    res.sendFile(filePath);
  } else {
    res.status(404).send("File loginadminguru.html tidak ditemukan di folder public");
  }
});

app.get("/login-admin-guru", (req, res) => {
  res.redirect("/loginadminguru.html");
});

app.get("/login-admin-guru.html", (req, res) => {
  res.redirect("/loginadminguru.html");
});

// ====================== ROUTES BASIC ======================
app.get("/", async (req, res) => {
  try {
    const db = await getDB();
    const [rows] = await db.execute("SELECT * FROM murid WHERE status_aktif=1 LIMIT 1");
    await db.end();

    if (rows.length) {
      req.session.user = {
        id: rows[0].id,
        nama: rows[0].nama,
        nis: rows[0].nis,
        role: "siswa",
      };
      return res.redirect("/users/dashboard.html");
    } else {
      req.session.user = {
        id: 1,
        nama: "Demo Siswa",
        nis: "DEMO001",
        role: "siswa",
      };
      return res.redirect("/users/dashboard.html");
    }
  } catch (err) {
    console.error("AUTO LOGIN ERROR:", err);
    req.session.user = {
      id: 1,
      nama: "Demo Siswa",
      nis: "DEMO001",
      role: "siswa",
    };
    return res.redirect("/users/dashboard.html");
  }
});

// ====================== DASHBOARD ======================
app.get("/admin/admin.html", isAdmin, (req, res) => {
  const filePath = path.join(__dirname, "admin", "admin.html");
  if (fs.existsSync(filePath)) {
    res.sendFile(filePath);
  } else {
    res.status(404).send("File admin.html tidak ditemukan di folder admin");
  }
});

app.get("/admin/kartu.html", isAdmin, (req, res) => {
  const filePath = path.join(__dirname, "admin", "kartu.html");
  if (fs.existsSync(filePath)) {
    res.sendFile(filePath);
  } else {
    res.status(404).send("File kartu.html tidak ditemukan di folder admin");
  }
});

app.get("/admin/rekap.html", isAdmin, (req, res) => {
  const filePath = path.join(__dirname, "admin", "rekap.html");
  if (fs.existsSync(filePath)) {
    res.sendFile(filePath);
  } else {
    res.status(404).send("File rekap.html tidak ditemukan di folder admin");
  }
});

app.get("/admin/izin.html", isAdmin, (req, res) => {
  const filePath = path.join(__dirname, "admin", "izin.html");
  if (fs.existsSync(filePath)) {
    res.sendFile(filePath);
  } else {
    res.status(404).send("File izin.html tidak ditemukan di folder admin");
  }
});

// ====================== HALAMAN GURU ======================
app.get("/guru/dashboard.html", isGuru, (req, res) => {
  const filePath = path.join(__dirname, "guru", "dashboard.html");
  if (fs.existsSync(filePath)) {
    res.sendFile(filePath);
  } else {
    res.status(404).send("File dashboard.html tidak ditemukan di folder guru");
  }
});

app.get("/guru/absen.html", isGuru, (req, res) => {
  const filePath = path.join(__dirname, "guru", "absen.html");
  if (fs.existsSync(filePath)) {
    res.sendFile(filePath);
  } else {
    res.status(404).send("File absen.html tidak ditemukan di folder guru");
  }
});

app.get("/guru/rekap.html", isGuru, (req, res) => {
  const filePath = path.join(__dirname, "guru", "rekap.html");
  if (fs.existsSync(filePath)) {
    res.sendFile(filePath);
  } else {
    res.status(404).send("File rekap.html tidak ditemukan di folder guru");
  }
});

app.get("/guru/izin.html", isGuru, (req, res) => {
  const filePath = path.join(__dirname, "guru", "izin.html");
  if (fs.existsSync(filePath)) {
    res.sendFile(filePath);
  } else {
    res.status(404).send("File izin.html tidak ditemukan di folder guru");
  }
});

app.get("/guru/kelola-izin.html", isGuru, (req, res) => {
  const filePath = path.join(__dirname, "guru", "kelola-izin.html");
  if (fs.existsSync(filePath)) {
    res.sendFile(filePath);
  } else {
    res.status(404).send("File kelola-izin.html tidak ditemukan di folder guru");
  }
});

// ====================== DASHBOARD SISWA ======================
app.get("/users/dashboard.html", (req, res) => {
  if (!req.session.user) {
    req.session.user = {
      id: 1,
      nama: "Demo Siswa",
      nis: "DEMO001",
      role: "siswa",
    };
  }
  
  const filePath = path.join(__dirname, "users", "dashboard.html");
  if (fs.existsSync(filePath)) {
    res.sendFile(filePath);
  } else {
    res.status(404).send("File dashboard.html tidak ditemukan di folder users");
  }
});

app.get("/users/izin.html", (req, res) => {
  if (!req.session.user) {
    req.session.user = {
      id: 1,
      nama: "Demo Siswa",
      nis: "DEMO001",
      role: "siswa",
    };
  }
  
  const filePath = path.join(__dirname, "users", "izin.html");
  if (fs.existsSync(filePath)) {
    res.sendFile(filePath);
  } else {
    res.status(404).send("File izin.html tidak ditemukan di folder users");
  }
});

app.get("/users/riwayat.html", (req, res) => {
  if (!req.session.user) {
    req.session.user = {
      id: 1,
      nama: "Demo Siswa",
      nis: "DEMO001",
      role: "siswa",
    };
  }
  
  const filePath = path.join(__dirname, "users", "riwayat.html");
  if (fs.existsSync(filePath)) {
    res.sendFile(filePath);
  } else {
    res.status(404).send("File riwayat.html tidak ditemukan di folder users");
  }
});

// ====================== API CEK SESSION ======================
app.get("/api/me", (req, res) => {
  if (req.session.user) {
    res.json({ user: req.session.user });
  } else {
    res.status(401).json({ error: "Not authenticated" });
  }
});

// ====================== API MURID (CRUD) ======================
app.get("/api/siswa", isAuthenticated, async (req, res) => {
  try {
    const db = await getDB();
    const [rows] = await db.execute(`
      SELECT m.*, k.nama_kelas 
      FROM murid m 
      LEFT JOIN kelas k ON m.kelas = k.id 
      ORDER BY k.nama_kelas, m.nama
    `);
    await db.end();
    
    res.json(rows);
  } catch (err) {
    console.error("API MURID ERROR:", err);
    res.status(500).json({ error: err.message });
  }
});

app.get("/api/siswa/:id", isAuthenticated, async (req, res) => {
  try {
    const { id } = req.params;
    const db = await getDB();
    const [rows] = await db.execute(`
      SELECT m.*, k.nama_kelas 
      FROM murid m 
      LEFT JOIN kelas k ON m.kelas = k.id 
      WHERE m.id = ?
    `, [id]);
    await db.end();
    
    if (rows.length === 0) {
      return res.status(404).json({ error: "Murid tidak ditemukan" });
    }
    
    res.json(rows[0]);
  } catch (err) {
    console.error("API MURID BY ID ERROR:", err);
    res.status(500).json({ error: err.message });
  }
});

app.post("/api/siswa", isAdmin, async (req, res) => {
  try {
    const { nis, nama, kelas, mac_address } = req.body;
    
    console.log("📝 Data siswa baru:", { nis, nama, kelas, mac_address });
    
    if (!nis || !nama || !kelas) {
      return res.status(400).json({ error: "NIS, Nama, dan Kelas harus diisi" });
    }
    
    const db = await getDB();
    
    const [existing] = await db.execute("SELECT id FROM murid WHERE nis = ?", [nis]);
    if (existing.length > 0) {
      await db.end();
      return res.status(400).json({ error: "NIS sudah terdaftar" });
    }
    
    const [result] = await db.execute(
      "INSERT INTO murid (nis, nama, kelas, mac_address) VALUES (?, ?, ?, ?)",
      [nis, nama, kelas, mac_address || null]
    );
    
    const muridId = result.insertId;
    console.log(`✅ Siswa baru ID: ${muridId} berhasil ditambahkan ke tabel murid`);
    
    await db.end();
    res.json({ 
      success: true, 
      message: "Murid berhasil ditambahkan", 
      id: muridId 
    });
    
  } catch (err) {
    console.error("❌ POST MURID ERROR:", err);
    res.status(500).json({ error: err.message });
  }
});

app.put("/api/siswa/:id", isAdmin, async (req, res) => {
  try {
    const { id } = req.params;
    const { nis, nama, kelas, mac_address } = req.body;
    
    console.log("Update data:", { id, nis, nama, kelas, mac_address });
    
    if (!nis || !nama || !kelas) {
      return res.status(400).json({ error: "NIS, Nama, dan Kelas harus diisi" });
    }
    
    const db = await getDB();
    
    const [existing] = await db.execute("SELECT id FROM murid WHERE nis = ? AND id != ?", [nis, id]);
    if (existing.length > 0) {
      await db.end();
      return res.status(400).json({ error: "NIS sudah terdaftar" });
    }
    
    const [result] = await db.execute(
      "UPDATE murid SET nis = ?, nama = ?, kelas = ?, mac_address = ? WHERE id = ?",
      [nis, nama, kelas, mac_address || null, id]
    );
    
    await db.end();
    
    if (result.affectedRows === 0) {
      return res.status(404).json({ error: "Murid tidak ditemukan" });
    }
    
    res.json({ success: true, message: "Murid berhasil diupdate" });
    
  } catch (err) {
    console.error("PUT MURID ERROR:", err);
    res.status(500).json({ error: err.message });
  }
});

app.delete("/api/siswa/:id", isAdmin, async (req, res) => {
  try {
    const { id } = req.params;
    const db = await getDB();
    
    const [result] = await db.execute("DELETE FROM murid WHERE id = ?", [id]);
    await db.end();
    
    if (result.affectedRows === 0) {
      return res.status(404).json({ error: "Murid tidak ditemukan" });
    }
    
    res.json({ success: true, message: "Murid berhasil dihapus" });
    
  } catch (err) {
    console.error("DELETE MURID ERROR:", err);
    res.status(500).json({ error: err.message });
  }
});

// ====================== API KELAS ======================
app.get("/api/kelas", isAuthenticated, async (req, res) => {
  try {
    const db = await getDB();
    const [rows] = await db.execute("SELECT * FROM kelas ORDER BY nama_kelas");
    await db.end();
    
    res.json(rows);
  } catch (err) {
    console.error("API KELAS ERROR:", err);
    res.status(500).json({ error: err.message });
  }
});

// ====================== API IZIN ======================
app.post("/api/izin/kirim", isAuthenticated, upload.single("bukti"), async (req, res) => {
  console.log('========== MENERIMA PERMOHONAN IZIN ==========');
  
  try {
    if (!req.session.user) {
      return res.status(401).json({ 
        success: false, 
        message: "Anda harus login terlebih dahulu" 
      });
    }

    console.log('Session user:', req.session.user);
    console.log('Request body:', req.body);
    console.log('Request file:', req.file);

    const { 
      siswa_nis, 
      siswa_nama, 
      kelas, 
      tanggal_izin, 
      jenis_izin,
      jam_mulai,
      jam_selesai,
      jam_masuk,
      jam_keluar,
      keterangan 
    } = req.body;

    if (!siswa_nis || !siswa_nama || !kelas || !tanggal_izin || !jenis_izin || !keterangan) {
      return res.status(400).json({ 
        success: false, 
        message: "Data tidak lengkap. Harap isi semua field yang wajib." 
      });
    }

    let hari = '';
    if (tanggal_izin) {
      const date = new Date(tanggal_izin);
      const days = ['Minggu', 'Senin', 'Selasa', 'Rabu', 'Kamis', 'Jumat', 'Sabtu'];
      hari = days[date.getDay()];
    }

    let buktiBase64 = null;
    let namaFile = null;

    if (req.file) {
      const fileData = fs.readFileSync(req.file.path);
      buktiBase64 = `data:${req.file.mimetype};base64,${fileData.toString('base64')}`;
      namaFile = req.file.filename;
      console.log('File bukti diproses:', namaFile);
    } else if (req.body.bukti_base64) {
      buktiBase64 = req.body.bukti_base64;
      console.log('Bukti base64 diterima');
    }

    const db = await getDB();
    console.log('Koneksi database berhasil');

    const [tables] = await db.execute("SHOW TABLES LIKE 'izin'");
    
    if (tables.length === 0) {
      await db.execute(`
        CREATE TABLE IF NOT EXISTS izin (
          id INT AUTO_INCREMENT PRIMARY KEY,
          nis VARCHAR(50) NOT NULL,
          nama_siswa VARCHAR(100) NOT NULL,
          kelas VARCHAR(50) NOT NULL,
          tanggal_izin DATE NOT NULL,
          hari_izin VARCHAR(20),
          jenis_izin VARCHAR(50) NOT NULL,
          jam_mulai TIME,
          jam_selesai TIME,
          jam_masuk TIME,
          jam_keluar TIME,
          keterangan TEXT,
          bukti_foto LONGTEXT,
          nama_file VARCHAR(255),
          status VARCHAR(20) DEFAULT 'menunggu',
          alasan_penolakan TEXT,
          tanggal_pengajuan DATETIME,
          tanggal_review DATETIME,
          direview_oleh VARCHAR(100),
          created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
        )
      `);
      console.log('Tabel izin dibuat');
    }

    const query = `
      INSERT INTO izin (
        nis, nama_siswa, kelas, tanggal_izin, hari_izin, jenis_izin,
        jam_mulai, jam_selesai, jam_masuk, jam_keluar,
        keterangan, bukti_foto, nama_file, status, tanggal_pengajuan
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'menunggu', NOW())
    `;

    const params = [
      siswa_nis, siswa_nama, kelas, tanggal_izin, hari, jenis_izin,
      jam_mulai || null, jam_selesai || null, jam_masuk || null, jam_keluar || null,
      keterangan, buktiBase64, namaFile
    ];

    console.log('Menjalankan query INSERT...');
    const [result] = await db.execute(query, params);
    
    console.log('Hasil INSERT:', result);
    console.log('ID data baru:', result.insertId);

    await db.end();
    console.log('Koneksi database ditutup');

    res.json({ 
      success: true, 
      message: "Permohonan izin berhasil dikirim!",
      id: result.insertId 
    });

  } catch (err) {
    console.error('ERROR KIRIM IZIN:', err);
    res.status(500).json({ 
      success: false, 
      message: "Terjadi kesalahan server: " + (err.sqlMessage || err.message)
    });
  }
});

app.get("/api/izin", isGuru, async (req, res) => {
  try {
    const { status, kelas, tanggal } = req.query;
    
    const db = await getDB();
    
    let query = `
      SELECT i.*, 
             DATE_FORMAT(i.tanggal_izin, '%d/%m/%Y') as tanggal_formatted,
             DATE_FORMAT(i.tanggal_pengajuan, '%d/%m/%Y %H:%i') as pengajuan_formatted
      FROM izin i
      WHERE 1=1
    `;
    
    const params = [];
    
    if (status && status !== '') {
      query += ' AND i.status = ?';
      params.push(status);
    }
    
    if (kelas && kelas !== '') {
      query += ' AND i.kelas = ?';
      params.push(kelas);
    }
    
    if (tanggal && tanggal !== '') {
      query += ' AND i.tanggal_izin = ?';
      params.push(tanggal);
    }
    
    query += ' ORDER BY i.tanggal_pengajuan DESC';
    
    const [rows] = await db.execute(query, params);
    await db.end();
    
    res.json(rows);
    
  } catch (err) {
    console.error("GET IZIN ERROR:", err);
    res.status(500).json({ error: err.message });
  }
});

app.get("/api/izin/:id", isAuthenticated, async (req, res) => {
  try {
    const { id } = req.params;
    
    const db = await getDB();
    
    const [rows] = await db.execute(
      `SELECT i.*, 
              DATE_FORMAT(i.tanggal_izin, '%d/%m/%Y') as tanggal_formatted,
              DATE_FORMAT(i.tanggal_pengajuan, '%d/%m/%Y %H:%i') as pengajuan_formatted
       FROM izin i
       WHERE i.id = ?`,
      [id]
    );
    
    await db.end();
    
    if (rows.length === 0) {
      return res.status(404).json({ error: "Data izin tidak ditemukan" });
    }
    
    res.json(rows[0]);
    
  } catch (err) {
    console.error("GET IZIN DETAIL ERROR:", err);
    res.status(500).json({ error: err.message });
  }
});

app.put("/api/izin/:id/status", isGuru, async (req, res) => {
  try {
    const { id } = req.params;
    const { status, alasan_penolakan } = req.body;
    
    if (!status || !['disetujui', 'ditolak'].includes(status)) {
      return res.status(400).json({ error: "Status tidak valid" });
    }
    
    const db = await getDB();
    
    const [izinRows] = await db.execute("SELECT * FROM izin WHERE id = ?", [id]);
    
    if (izinRows.length === 0) {
      await db.end();
      return res.status(404).json({ error: "Data izin tidak ditemukan" });
    }
    
    const query = status === 'ditolak' 
      ? "UPDATE izin SET status = ?, alasan_penolakan = ?, tanggal_review = NOW(), direview_oleh = ? WHERE id = ?"
      : "UPDATE izin SET status = ?, tanggal_review = NOW(), direview_oleh = ? WHERE id = ?";
    
    const params = status === 'ditolak'
      ? [status, alasan_penolakan, req.session.user.nama || req.session.user.username, id]
      : [status, req.session.user.nama || req.session.user.username, id];
    
    await db.execute(query, params);
    
    // Jika izin disetujui dan jenisnya izin/sakit, update absensi
    if (status === 'disetujui') {
      const [izinData] = await db.execute("SELECT nis, tanggal_izin, jenis_izin FROM izin WHERE id = ?", [id]);
      if (izinData.length > 0) {
        const absensiStatus = izinData[0].jenis_izin === 'Sakit' ? 'sakit' : 'izin';
        await catatAbsensi(izinData[0].nis, null, absensiStatus);
        console.log(`✅ Absensi otomatis: ${izinData[0].nis} - ${absensiStatus} pada ${izinData[0].tanggal_izin}`);
      }
    }
    
    await db.end();
    
    res.json({ 
      success: true, 
      message: `Izin berhasil ${status === 'disetujui' ? 'disetujui' : 'ditolak'}` 
    });
    
  } catch (err) {
    console.error("UPDATE STATUS IZIN ERROR:", err);
    res.status(500).json({ error: err.message });
  }
});

app.get("/api/izin/statistik/ringkasan", isAuthenticated, async (req, res) => {
  try {
    const db = await getDB();
    
    const [rows] = await db.execute(`
      SELECT 
        COUNT(*) as total,
        SUM(CASE WHEN status = 'menunggu' THEN 1 ELSE 0 END) as menunggu,
        SUM(CASE WHEN status = 'disetujui' THEN 1 ELSE 0 END) as disetujui,
        SUM(CASE WHEN status = 'ditolak' THEN 1 ELSE 0 END) as ditolak,
        SUM(CASE WHEN jenis_izin = 'Izin Masuk' THEN 1 ELSE 0 END) as izin_masuk,
        SUM(CASE WHEN jenis_izin = 'Izin Keluar' THEN 1 ELSE 0 END) as izin_keluar,
        SUM(CASE WHEN jenis_izin = 'Sakit' THEN 1 ELSE 0 END) as sakit,
        SUM(CASE WHEN jenis_izin = 'Dispensasi' THEN 1 ELSE 0 END) as dispensasi
      FROM izin
      WHERE MONTH(tanggal_izin) = MONTH(CURRENT_DATE())
      AND YEAR(tanggal_izin) = YEAR(CURRENT_DATE())
    `);
    
    await db.end();
    
    res.json(rows[0] || {
      total: 0, menunggu: 0, disetujui: 0, ditolak: 0,
      izin_masuk: 0, izin_keluar: 0, sakit: 0, dispensasi: 0
    });
    
  } catch (err) {
    console.error("STATISTIK IZIN ERROR:", err);
    res.status(500).json({ error: err.message });
  }
});

app.get("/api/izin/siswa/:nis", isAuthenticated, async (req, res) => {
  try {
    const { nis } = req.params;
    
    const db = await getDB();
    
    const [rows] = await db.execute(`
      SELECT i.*, 
             DATE_FORMAT(i.tanggal_izin, '%d/%m/%Y') as tanggal_formatted,
             DATE_FORMAT(i.tanggal_pengajuan, '%d/%m/%Y %H:%i') as pengajuan_formatted
      FROM izin i
      WHERE i.nis = ?
      ORDER BY i.tanggal_pengajuan DESC
    `, [nis]);
    
    await db.end();
    
    res.json(rows);
    
  } catch (err) {
    console.error("RIWAYAT IZIN SISWA ERROR:", err);
    res.status(500).json({ error: err.message });
  }
});

// ====================== API GURU ======================
app.get("/api/guru/kelas", isGuru, async (req, res) => {
  try {
    const db = await getDB();
    const [rows] = await db.execute(`
      SELECT k.*, COUNT(m.id) as jumlah_siswa
      FROM kelas k
      LEFT JOIN murid m ON k.id = m.kelas
      GROUP BY k.id
      ORDER BY k.nama_kelas
    `);
    await db.end();
    
    res.json(rows);
  } catch (err) {
    console.error("API GURU KELAS ERROR:", err);
    res.status(500).json([]);
  }
});

app.get("/api/guru/rekap", isGuru, async (req, res) => {
  const { kelas_id } = req.query;

  try {
    const db = await getDB();
    
    let query = `
      SELECT m.id, m.nis, m.nama, k.nama_kelas,
             0 as hadir,
             0 as izin,
             0 as sakit,
             0 as alpha
      FROM murid m
      JOIN kelas k ON m.kelas = k.id
    `;
    
    const params = [];
    if (kelas_id) {
      query += ' WHERE m.kelas = ?';
      params.push(kelas_id);
    }
    
    query += ' ORDER BY k.nama_kelas, m.nama';
    
    const [rows] = await db.execute(query, params);
    await db.end();
    
    res.json(rows);
  } catch (err) {
    console.error("API GURU REKAP ERROR:", err);
    res.status(500).json({ error: err.message, detail: err.sqlMessage });
  }
});

// ====================== REDIRECT ======================
app.get("/admin/rekap_kehadiran.html", isAdmin, (req, res) => {
  res.redirect("/admin/rekap.html");
});

app.get("/guru/rekap_siswa.html", isGuru, (req, res) => {
  res.redirect("/guru/rekap.html");
});

// ====================== REGISTER SISWA ======================
app.post("/register-siswa", async (req, res) => {
  res.send(`<script>
    alert("Registrasi siswa tidak diperlukan. Anda akan langsung diarahkan ke dashboard.");
    location.href="/users/dashboard.html";
  </script>`);
});

// ====================== LOGIN SISWA ======================
app.post("/login", async (req, res) => {
  req.session.user = {
    id: 1,
    nama: "Demo Siswa",
    nis: "DEMO001",
    role: "siswa",
  };
  
  req.session.save((err) => {
    if (err) {
      console.error("Session save error:", err);
    }
    res.redirect("/users/dashboard.html");
  });
});

// ====================== LOGIN ADMIN & GURU ======================
app.post("/login-admin-guru", async (req, res) => {
  const { username, password, role } = req.body;

  try {
    const db = await getDB();
    
    const [roleTables] = await db.execute("SHOW TABLES LIKE 'roles'");
    if (roleTables.length === 0) {
      await db.end();
      return res.send(`<script>
        alert("Tabel roles tidak ditemukan. Jalankan SQL terlebih dahulu.");
        window.location.href="/loginadminguru.html";
      </script>`);
    }
    
    const [roleRows] = await db.execute("SELECT id FROM roles WHERE role_name = ?", [role]);
    
    if (roleRows.length === 0) {
      await db.end();
      return res.send(`<script>
        alert("Login gagal: Role tidak valid");
        window.location.href="/loginadminguru.html";
      </script>`);
    }
    
    const roleId = roleRows[0].id;
    
    const [rows] = await db.execute(
      "SELECT u.*, r.role_name FROM users u JOIN roles r ON u.role_id = r.id WHERE u.username=? AND u.role_id=? LIMIT 1",
      [username, roleId]
    );
    
    await db.end();

    if (!rows.length) {
      return res.send(`<script>
        alert("Login gagal: Username tidak ditemukan");
        window.location.href="/loginadminguru.html";
      </script>`);
    }

    if (rows[0].password !== password) {
      return res.send(`<script>
        alert("Login gagal: Password salah");
        window.location.href="/loginadminguru.html";
      </script>`);
    }

    req.session.user = { 
      id: rows[0].id, 
      username: rows[0].username,
      nama: rows[0].nama_lengkap || username,
      role: rows[0].role_name
    };

    req.session.save((err) => {
      if (err) {
        console.error("Session save error:", err);
        return res.send(`<script>
          alert("Error menyimpan session");
          window.location.href="/loginadminguru.html";
        </script>`);
      }
      
      if (role === "admin") {
        res.redirect("/admin/admin.html");
      } else {
        res.redirect("/guru/dashboard.html");
      }
    });

  } catch (err) {
    console.error("LOGIN ADMIN ERROR:", err);
    res.send(`<script>
      alert("Terjadi kesalahan: ${err.message}");
      window.location.href="/loginadminguru.html";
    </script>`);
  }
});

// ====================== IZIN SISWA (ENDPOINT LAMA) ======================
app.post("/izin/kirim", upload.single("bukti"), async (req, res) => {
  if (!req.session.user || req.session.user.role !== "siswa") {
    return res.status(403).json({ message: "Unauthorized" });
  }

  const { nama, kelas, alasan } = req.body;
  const bukti = req.file ? req.file.filename : null;

  try {
    const db = await getDB();
    
    const [tables] = await db.execute("SHOW TABLES LIKE 'izin_siswa'");
    if (tables.length === 0) {
      await db.execute(`
        CREATE TABLE IF NOT EXISTS izin_siswa (
          id INT AUTO_INCREMENT PRIMARY KEY,
          siswa_id INT NOT NULL,
          nama VARCHAR(100) NOT NULL,
          kelas VARCHAR(50) NOT NULL,
          alasan TEXT,
          bukti VARCHAR(255),
          status VARCHAR(20) DEFAULT 'menunggu',
          tanggal DATETIME,
          created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
        )
      `);
    }
    
    await db.execute(
      `INSERT INTO izin_siswa 
       (siswa_id, nama, kelas, alasan, bukti, status, tanggal)
       VALUES (?, ?, ?, ?, ?, 'menunggu', NOW())`,
      [req.session.user.id, nama, kelas, alasan, bukti]
    );
    await db.end();

    res.json({ success: true });
  } catch (err) {
    console.error("IZIN ERROR:", err);
    res.status(500).json({ success: false });
  }
});

app.get("/guru/izin", isGuru, async (req, res) => {
  try {
    const db = await getDB();
    
    const [tables] = await db.execute("SHOW TABLES LIKE 'izin_siswa'");
    if (tables.length === 0) {
      await db.end();
      return res.json([]);
    }
    
    const [rows] = await db.execute(
      "SELECT * FROM izin_siswa WHERE status='menunggu' ORDER BY tanggal DESC"
    );
    await db.end();

    res.json(rows);
  } catch (err) {
    console.error("GURU IZIN ERROR:", err);
    res.status(500).json([]);
  }
});

app.post("/guru/izin/update", isGuru, async (req, res) => {
  const { id, status } = req.body;

  try {
    const db = await getDB();
    
    const [tables] = await db.execute("SHOW TABLES LIKE 'izin_siswa'");
    if (tables.length === 0) {
      await db.end();
      return res.json({ success: false });
    }
    
    await db.execute("UPDATE izin_siswa SET status=? WHERE id=?", [status, id]);
    await db.end();

    res.json({ success: true });
  } catch (err) {
    console.error("UPDATE IZIN ERROR:", err);
    res.status(500).json({ success: false });
  }
});

app.get("/guru/riwayat-izin", isGuru, async (req, res) => {
  try {
    const db = await getDB();
    
    const [tables] = await db.execute("SHOW TABLES LIKE 'izin_siswa'");
    if (tables.length === 0) {
      await db.end();
      return res.json([]);
    }
    
    const [rows] = await db.execute(
      "SELECT * FROM izin_siswa WHERE status!='menunggu' ORDER BY tanggal DESC"
    );
    await db.end();

    res.json(rows);
  } catch (err) {
    console.error("RIWAYAT IZIN ERROR:", err);
    res.status(500).json([]);
  }
});

// ====================== LOGOUT ======================
app.get("/logout", (req, res) => {
  req.session.destroy((err) => {
    if (err) {
      console.error("LOGOUT ERROR:", err);
    }
    res.clearCookie("connect.sid");
    res.clearCookie("smart-saga.sid");
    res.redirect("/loginadminguru.html");
  });
});

// ====================== TEST ROUTES ======================
app.get("/test-admin", (req, res) => {
  req.session.user = {
    id: 1,
    username: "admin",
    nama: "Administrator",
    role: "admin"
  };
  
  req.session.save((err) => {
    if (err) {
      console.error("Session save error:", err);
    }
    res.redirect("/admin/rekap.html");
  });
});

app.get("/test-guru", (req, res) => {
  req.session.user = {
    id: 2,
    username: "guru",
    nama: "Guru Testing",
    role: "guru"
  };
  
  req.session.save((err) => {
    if (err) {
      console.error("Session save error:", err);
    }
    res.redirect("/guru/kelola-izin.html");
  });
});

app.get("/test-session", (req, res) => {
  res.json({
    sessionID: req.sessionID,
    session: req.session,
    user: req.session.user || null,
    cookies: req.headers.cookie
  });
});

app.get("/test-murid", async (req, res) => {
  try {
    const db = await getDB();
    
    const [tables] = await db.execute("SHOW TABLES LIKE 'murid'");
    
    if (tables.length === 0) {
      await db.end();
      return res.json({ 
        success: false, 
        message: "Tabel 'murid' tidak ditemukan. Jalankan SQL create table terlebih dahulu." 
      });
    }
    
    const [count] = await db.execute("SELECT COUNT(*) as total FROM murid");
    const [sample] = await db.execute("SELECT * FROM murid ORDER BY id DESC LIMIT 5");
    
    await db.end();
    
    res.json({
      success: true,
      message: "Koneksi database OK",
      total_data: count[0].total,
      sample_data: sample
    });
    
  } catch (err) {
    console.error("TEST MURID ERROR:", err);
    res.status(500).json({ success: false, error: err.message });
  }
});

app.post("/test-tambah-siswa", async (req, res) => {
  try {
    const db = await getDB();
    
    const nis = "TEST" + Math.floor(Math.random() * 1000);
    
    const [result] = await db.execute(
      "INSERT INTO murid (nis, nama, kelas) VALUES (?, ?, ?)",
      [nis, "Test Siswa", 1]
    );
    
    const muridId = result.insertId;
    console.log(`✅ Test siswa ditambahkan dengan ID: ${muridId}`);
    
    await db.end();
    
    res.json({
      success: true,
      message: "Test siswa berhasil ditambahkan (hanya ke tabel murid)",
      id: muridId,
      nis: nis
    });
    
  } catch (err) {
    console.error("TEST TAMBAH SISWA ERROR:", err);
    res.status(500).json({ success: false, error: err.message });
  }
});

// ====================== MQTT ======================
let mqttClient = null;

function initMQTT() {
  try {
    mqttClient = mqtt.connect({
      host: "d4074ff835754387b943f21e95168512.s1.eu.hivemq.cloud",
      port: 8883,
      protocol: "mqtts",
      username: "school-absensi",
      password: "School12",
    });

    mqttClient.on("connect", () => {
      mqttClient.subscribe("absensi/rfid");
      console.log("📡 MQTT Connected to HiveMQ Cloud");
      console.log("📡 Subscribed to topic: absensi/rfid");
    });

    mqttClient.on("error", (err) => {
      console.error("❌ MQTT Error:", err.message);
    });
    
    mqttClient.on("message", (topic, message) => {
      const msgStr = message.toString();
      console.log(`📨 MQTT Message [${topic}]:`, msgStr);
      
      // Proses absensi dari MQTT
      try {
        // Coba parse JSON
        const data = JSON.parse(msgStr);
        const uid = data.uid || data.rfid || data.card_uid || msgStr;
        processRFIDAttendance(uid, msgStr);
      } catch (e) {
        // Bukan JSON, langsung gunakan string sebagai UID
        processRFIDAttendance(msgStr, msgStr);
      }
    });
    
  } catch (err) {
    console.error("❌ MQTT Init Error:", err.message);
  }
}

initMQTT();

// ====================== CREATE NECESSARY FOLDERS ======================
function createRequiredFolders() {
  const folders = ['admin', 'guru', 'users', 'public', 'uploads'];
  
  folders.forEach(folder => {
    const folderPath = path.join(__dirname, folder);
    if (!fs.existsSync(folderPath)) {
      fs.mkdirSync(folderPath, { recursive: true });
      console.log(`📁 Created folder: ${folder}`);
    }
  });
}

createRequiredFolders();

// ====================== START SERVER ======================
server.listen(PORT, async () => {
  console.log('==========================================');
  console.log(`🚀 Server running at http://localhost:${PORT}`);
  console.log('==========================================');
  console.log(`📊 Admin Kartu: http://localhost:${PORT}/admin/kartu.html`);
  console.log(`📊 Admin Rekap: http://localhost:${PORT}/admin/rekap.html`);
  console.log(`📊 Admin Izin: http://localhost:${PORT}/admin/izin.html`);
  console.log(`📊 Guru Rekap: http://localhost:${PORT}/guru/rekap.html`);
  console.log(`📝 Guru Kelola Izin: http://localhost:${PORT}/guru/kelola-izin.html`);
  console.log(`📝 Guru Absen: http://localhost:${PORT}/guru/absen.html`);
  console.log(`🔐 Admin/Guru Login: http://localhost:${PORT}/loginadminguru.html`);
  console.log(`👤 Siswa Dashboard: http://localhost:${PORT}/users/dashboard.html`);
  console.log(`👤 Siswa Izin: http://localhost:${PORT}/users/izin.html`);
  console.log(`👤 Siswa Riwayat: http://localhost:${PORT}/users/riwayat.html`);
  console.log(`🏠 Home: http://localhost:${PORT}/`);
  console.log(`🧪 Test Admin: http://localhost:${PORT}/test-admin`);
  console.log(`🧪 Test Guru: http://localhost:${PORT}/test-guru`);
  console.log(`🔍 Test Session: http://localhost:${PORT}/test-session`);
  console.log(`🧪 Test Database Murid: http://localhost:${PORT}/test-murid`);
  console.log(`🧪 Test Tambah Siswa: http://localhost:${PORT}/test-tambah-siswa (POST)`);
  console.log('==========================================');
  console.log('🔌 RFID CONFIGURATION:');
  if (RFID_PORT && SerialPort) {
    console.log(`   ✅ Hardware RFID ENABLED`);
    console.log(`   📟 Port: ${RFID_PORT}`);
    console.log(`   ⚡ Baudrate: ${RFID_BAUDRATE}`);
  } else if (!RFID_PORT) {
    console.log(`   ⚠️ Hardware RFID DISABLED (RFID_PORT = null)`);
    console.log(`   📡 MQTT: ENABLED (HiveMQ Cloud)`);
    console.log(`   🧪 Simulasi: ENABLED (POST /api/simulate-rfid)`);
    console.log(`   💡 Sistem tetap berjalan dengan MQTT dan simulasi!`);
  } else if (!SerialPort) {
    console.log(`   ⚠️ Hardware RFID DISABLED (SerialPort library not installed)`);
    console.log(`   💡 Install dengan: npm install serialport @serialport/parser-readline`);
  }
  console.log('==========================================');
  console.log('📌 FITUR ABSENSI HARIAN:');
  console.log('📌 - Generate ALPHA otomatis setiap hari jam 00:00');
  console.log('📌 - RFID tap mengubah ALPHA → HADIR');
  console.log('📌 - Rekap dihitung dari absensi_harian');
  console.log('📌 - GET /api/rekap (dengan filter kelas & search)');
  console.log('📌 - GET /api/status-hari-ini (statistik hari ini)');
  console.log('📌 - POST /api/absen (manual absen oleh guru)');
  console.log('==========================================');
});

// Inisialisasi tabel dan schedule
setTimeout(async () => {
  await createAbsensiTable();
  await generateAbsensiAlpha();
  scheduleDailyAlpha();
  initRFID();
}, 2000);