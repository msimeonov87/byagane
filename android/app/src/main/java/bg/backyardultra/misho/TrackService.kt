package bg.backyardultra.misho

import android.annotation.SuppressLint
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.location.Location
import android.location.LocationListener
import android.location.LocationManager
import android.os.BatteryManager
import android.os.Build
import android.os.Handler
import android.os.HandlerThread
import android.os.IBinder
import android.os.PowerManager
import android.speech.tts.TextToSpeech
import org.json.JSONObject
import java.util.Locale
import java.util.concurrent.Executors

/**
 * Услуга на преден план: GPS на ~3 сек (икономично – на минута), точка на всеки 15 м или на минута,
 * праща на сървъра на 15 сек (неизпратените чакат във файл), пази се сама (рестартира GPS, ако замлъкне,
 * минава на мрежово местоположение, при слаба батерия – на икономичен режим) и показва/чете съобщенията.
 */
class TrackService : Service() {
    companion object {
        const val CH_RUN = "run"; const val CH_MSG = "msg"; const val NID = 1
        @Volatile var running = false
        @Volatile var km = 0.0
        @Volatile var startMs = 0L
        @Volatile var lastFix: Location? = null
        @Volatile var lastSentMs = 0L
        @Volatile var lastErr = ""
        @Volatile var pend = 0
        @Volatile var ecoNow = false
        @Volatile var usingNet = false
        fun battery(c: Context): Int = (c.getSystemService(Context.BATTERY_SERVICE) as BatteryManager).getIntProperty(BatteryManager.BATTERY_PROPERTY_CAPACITY)
        fun charging(c: Context): Boolean = (c.getSystemService(Context.BATTERY_SERVICE) as BatteryManager).isCharging
        fun start(c: Context) { val i = Intent(c, TrackService::class.java); if (Build.VERSION.SDK_INT >= 26) c.startForegroundService(i) else c.startService(i) }
        fun stop(c: Context) { c.startService(Intent(c, TrackService::class.java).setAction("stop")) }
    }

    private lateinit var lm: LocationManager
    private var wl: PowerManager.WakeLock? = null
    private lateinit var ht: HandlerThread
    private lateinit var h: Handler
    private val io = Executors.newSingleThreadExecutor()
    private var kept: Location? = null
    private var sending = false
    private var lastGpsMs = 0L
    private var autoEco = false
    private var lastBattLog = System.currentTimeMillis()
    private var tts: TextToSpeech? = null
    private var ttsOk = false

    override fun onBind(i: Intent?): IBinder? = null

    override fun onCreate() {
        super.onCreate()
        lm = getSystemService(LOCATION_SERVICE) as LocationManager
        ht = HandlerThread("track").apply { start() }; h = Handler(ht.looper)
        val nm = getSystemService(NotificationManager::class.java)
        nm.createNotificationChannel(NotificationChannel(CH_RUN, "Проследяване", NotificationManager.IMPORTANCE_LOW))
        nm.createNotificationChannel(NotificationChannel(CH_MSG, "Съобщения от следящите", NotificationManager.IMPORTANCE_HIGH))
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        if (intent?.action == "stop") { finish(); return START_NOT_STICKY }
        val p = Store.prefs(this)
        if (intent == null && !p.getBoolean("on", false)) { stopSelf(); return START_NOT_STICKY }   // рестарт от системата, а проследяването е спряно
        if (!running) {
            val fresh = !p.getBoolean("on", false)
            if (fresh) p.edit().putInt("batt0", battery(this)).putLong("battT", System.currentTimeMillis()).putBoolean("first", true).putBoolean("on", true).putLong("start", System.currentTimeMillis()).putFloat("km", 0f).putLong("msgSince", System.currentTimeMillis() / 1000).apply()
            startMs = p.getLong("start", System.currentTimeMillis()); km = p.getFloat("km", 0f).toDouble()
            try { if (Build.VERSION.SDK_INT >= 29) startForeground(NID, notif(), ServiceInfo.FOREGROUND_SERVICE_TYPE_LOCATION) else startForeground(NID, notif()) }
            catch (e: Exception) { Store.log(this, "не може да тръгне на преден план: ${e.message}"); stopSelf(); return START_NOT_STICKY }
            running = true
            Store.log(this, if (fresh) "СТАРТ" else "продължава след рестарт")
            wl = (getSystemService(POWER_SERVICE) as PowerManager).newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "misho:track").apply { setReferenceCounted(false); acquire(36 * 3600 * 1000L) }
            startGps()
            if (p.getBoolean("first", false)) { val t0 = startMs / 1000; io.execute { Net.req(Store.server(this) + "/loc/event", "POST", JSONObject().put("id", Store.id(this)).put("ev", "start").put("t", t0).toString().toByteArray()) } }
            if (p.getBoolean("tts", false)) tts = TextToSpeech(this) { s -> ttsOk = s == TextToSpeech.SUCCESS; if (ttsOk) tts?.language = Locale("bg", "BG") }
            h.postDelayed(tick, 5000); h.postDelayed(msgTick, 15000)
        }
        return START_STICKY
    }

    private fun eco() = Store.prefs(this).getBoolean("eco", false) || autoEco

    @SuppressLint("MissingPermission")
    private fun startGps() {
        try { lm.removeUpdates(gps) } catch (e: Exception) {}
        ecoNow = eco()
        try { lm.requestLocationUpdates(LocationManager.GPS_PROVIDER, if (ecoNow) 60000L else 3000L, 0f, gps, ht.looper); lastGpsMs = System.currentTimeMillis() }
        catch (e: Exception) { lastErr = "GPS: " + (e.message ?: "няма разрешение"); Store.log(this, lastErr) }
    }

    @SuppressLint("MissingPermission")
    private fun netOn(on: Boolean) {
        if (on == usingNet) return
        usingNet = on
        try {
            if (on) { lm.requestLocationUpdates(LocationManager.NETWORK_PROVIDER, 30000L, 0f, net, ht.looper); Store.log(this, "няма GPS – временно по мрежата") }
            else { lm.removeUpdates(net); Store.log(this, "GPS се върна") }
        } catch (e: Exception) { usingNet = false }
    }

    private val gps = LocationListener { l -> lastGpsMs = System.currentTimeMillis(); if (usingNet && (!l.hasAccuracy() || l.accuracy <= 40)) netOn(false); onFix(l, false) }
    private val net = LocationListener { l -> onFix(l, true) }

    private fun onFix(l: Location, fromNet: Boolean) {
        if (!fromNet || lastFix == null || System.currentTimeMillis() - lastGpsMs > 60000) lastFix = l
        val maxAcc = if (fromNet) 150f else 40f
        if (l.hasAccuracy() && l.accuracy > maxAcc) return
        val k = kept
        val d = if (k == null) 0f else k.distanceTo(l)
        val dt = if (k == null) Long.MAX_VALUE else l.time - k.time
        if (ecoNow) { if (k != null && dt < 50000) return }
        else if (k != null && d < 15 && dt < 60000) return            // твърде близо – чака 15 м или минута
        if (!fromNet && k != null && d >= 15 && l.accuracy <= 25) km += d / 1000.0
        kept = l
        val o = JSONObject().put("device_id", Store.id(this)).put("lat", l.latitude).put("lon", l.longitude)
            .put("timestamp", l.time / 1000.0).put("accuracy", if (l.hasAccuracy()) l.accuracy.toDouble() else 0.0)
            .put("altitude", if (l.hasAltitude()) l.altitude else 0.0).put("battery", JSONObject().put("level", battery(this) / 100.0))
        watchBatt()?.let { o.put("watch", it) }
        val p = Store.prefs(this)
        if (p.getBoolean("first", false)) { o.put("start", true); p.edit().putBoolean("first", false).apply() }
        Store.enqueue(this, o)
        p.edit().putFloat("km", km.toFloat()).apply()
    }

    private val tick = object : Runnable {
        override fun run() {
            watchdog(); send(); updateNotif()
            h.postDelayed(this, 15000)
        }
    }

    /** GPS замлъкнал над 2 мин → рестарт + мрежа; слаба батерия → икономичен режим. */
    private fun watchdog() {
        val now = System.currentTimeMillis()
        val limit = if (ecoNow) 180000L else 120000L
        if (now - lastGpsMs > limit) { Store.log(this, "GPS мълчи ${(now - lastGpsMs) / 1000} сек – рестартирам го"); startGps(); netOn(true); lastGpsMs = now - limit / 2 }
        val b = battery(this)
        if (now - lastBattLog > 15 * 60000L) { lastBattLog = now; Store.log(this, "батерия $b%" + (if (charging(this)) " (зарежда)" else "") + battRate()) }
        if (!autoEco && b <= 20 && !charging(this)) { autoEco = true; Store.log(this, "батерия $b% – минавам на икономичен режим"); startGps() }
        else if (autoEco && (b >= 30 || charging(this))) { autoEco = false; Store.log(this, "батерия $b% – обратно на висока точност"); startGps() }
    }

    private fun send() {
        if (sending) return
        val lines = Store.pending(this, 300); pend = Store.pendingCount(this)
        if (lines.isEmpty()) return
        sending = true
        io.execute {
            try {
                val r = Net.req(Store.server(this) + "/loc", "POST", Store.toArray(lines).toString().toByteArray())
                if (r.first in 200..299) {
                    if (lastErr.isNotEmpty()) Store.log(this, "връзката е наред, изпратени ${lines.size} точки")
                    Store.drop(this, lines.size); lastSentMs = System.currentTimeMillis(); lastErr = ""
                } else {
                    val e = if (r.first == 403) "грешен идентификатор" else if (r.first < 0) "няма връзка (точките чакат)" else "сървър: " + r.first
                    if (e != lastErr) Store.log(this, e)
                    lastErr = e
                }
                pend = Store.pendingCount(this)
            } finally { sending = false }
        }
    }

    private val msgTick = object : Runnable {
        override fun run() {
            io.execute { pollMsgs() }
            h.postDelayed(this, 60000)
        }
    }

    private fun pollMsgs() {
        val p = Store.prefs(this); val since = p.getLong("msgSince", System.currentTimeMillis() / 1000)
        val r = Net.req(Store.server(this) + "/api/msgs?since=" + (System.currentTimeMillis() / 1000 - 24 * 3600))
        if (r.first != 200) return
        try {
            val a = JSONObject(r.second).optJSONArray("msgs") ?: return
            Store.saveMsgs(this, a)
            var mx = since
            val nm = getSystemService(NotificationManager::class.java)
            for (i in 0 until a.length()) {
                val m = a.getJSONObject(i); val t = m.optLong("t"); if (t < since) continue; if (t > mx) mx = t
                if (m.optBoolean("me")) continue
                val open = PendingIntent.getActivity(this, 2, Intent(this, MainActivity::class.java), PendingIntent.FLAG_IMMUTABLE)
                val n = Notification.Builder(this, CH_MSG).setSmallIcon(android.R.drawable.sym_action_chat)
                    .setContentTitle("💬 " + m.optString("n")).setContentText(m.optString("m"))
                    .setStyle(Notification.BigTextStyle().bigText(m.optString("m"))).setContentIntent(open).setAutoCancel(true).build()
                nm.notify(1000 + (t % 100000).toInt(), n)
                if (ttsOk && p.getBoolean("tts", false)) tts?.speak(m.optString("n") + " пише: " + m.optString("m"), TextToSpeech.QUEUE_ADD, null, "m$t")
            }
            p.edit().putLong("msgSince", mx + 1).apply()
        } catch (e: Exception) {}
    }

    /** разход от старта: % на час (без времето на зарядно не се отчита отделно) */
    private fun battRate(): String {
        val p = Store.prefs(this); val b0 = p.getInt("batt0", -1); val t0 = p.getLong("battT", 0L); val h = (System.currentTimeMillis() - t0) / 3600000.0
        if (b0 < 0 || h < 0.2) return ""
        val used = b0 - battery(this); return if (used <= 0) "" else " · от старта: −$used%% за %.1f ч ≈ %.1f%%/ч".format(h, used / h)
    }

    /** батерията на часовника COROS, ако телефонът я знае (свързано Bluetooth устройство); иначе null */
    private var watchAt = 0L; private var watchVal: Int? = null
    @SuppressLint("MissingPermission")
    private fun watchBatt(): Int? {
        val now = System.currentTimeMillis(); if (now - watchAt < 120000) return watchVal
        watchAt = now; watchVal = null
        try {
            if (Build.VERSION.SDK_INT >= 31 && checkSelfPermission(android.Manifest.permission.BLUETOOTH_CONNECT) != android.content.pm.PackageManager.PERMISSION_GRANTED) return null
            val bm = getSystemService(android.bluetooth.BluetoothManager::class.java) ?: return null
            for (d in bm.adapter?.bondedDevices ?: emptySet()) {
                val n = (d.name ?: "").uppercase(); if (!n.contains("COROS") && !n.contains("PACE") && !n.contains("APEX") && !n.contains("VERTIX") && !n.contains("NOMAD")) continue
                val lvl = d.javaClass.getMethod("getBatteryLevel").invoke(d) as Int
                if (lvl in 0..100) { if (watchVal == null) Store.log(this, "часовник ${d.name}: $lvl%"); watchVal = lvl; break }
            }
        } catch (e: Exception) {}
        return watchVal
    }

    private fun fmtTime(ms: Long): String { val s = ms / 1000; return "%d:%02d".format(s / 3600, s / 60 % 60) }

    private fun notif(): Notification {
        val open = PendingIntent.getActivity(this, 1, Intent(this, MainActivity::class.java), PendingIntent.FLAG_IMMUTABLE)
        val ago = if (lastSentMs > 0) "изпратено преди " + ((System.currentTimeMillis() - lastSentMs) / 1000) + " сек" else "чака първа точка"
        val mode = if (ecoNow) " · икономичен" else ""
        val txt = "%.2f км · %s · %s%s · 🔋%d%%%s".format(km, fmtTime(System.currentTimeMillis() - startMs), if (lastErr.isNotEmpty()) "$lastErr · " else "", ago, battery(this), mode)
        return Notification.Builder(this, CH_RUN).setSmallIcon(android.R.drawable.ic_menu_mylocation)
            .setContentTitle("Мишо на живо – проследяването е включено").setContentText(txt).setOngoing(true).setContentIntent(open).build()
    }

    private fun updateNotif() { if (running) getSystemService(NotificationManager::class.java).notify(NID, notif()) }

    private fun finish() {
        try { lm.removeUpdates(gps) } catch (e: Exception) {}
        try { lm.removeUpdates(net) } catch (e: Exception) {}
        usingNet = false
        h.removeCallbacksAndMessages(null)
        running = false
        Store.prefs(this).edit().putBoolean("on", false).apply()
        Store.log(this, "СТОП · %.2f км · батерия ${battery(this)}%%".format(km) + battRate())
        io.execute {
            val lines = Store.pending(this, 300); if (lines.isNotEmpty()) { val r = Net.req(Store.server(this) + "/loc", "POST", Store.toArray(lines).toString().toByteArray()); if (r.first in 200..299) Store.drop(this, lines.size) }
            Net.req(Store.server(this) + "/loc/event", "POST", JSONObject().put("id", Store.id(this)).put("ev", "stop").put("t", System.currentTimeMillis() / 1000).toString().toByteArray())
        }
        try { wl?.release() } catch (e: Exception) {}
        try { tts?.shutdown() } catch (e: Exception) {}
        if (Build.VERSION.SDK_INT >= 24) stopForeground(STOP_FOREGROUND_REMOVE) else @Suppress("DEPRECATION") stopForeground(true)
        stopSelf()
    }

    override fun onDestroy() {
        running = false
        try { lm.removeUpdates(gps) } catch (e: Exception) {}
        try { lm.removeUpdates(net) } catch (e: Exception) {}
        try { tts?.shutdown() } catch (e: Exception) {}
        ht.quitSafely(); super.onDestroy()
    }
}
