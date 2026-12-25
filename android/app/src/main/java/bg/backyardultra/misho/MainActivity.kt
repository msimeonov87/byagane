package bg.backyardultra.misho

import android.Manifest
import android.app.Activity
import android.content.Intent
import android.content.pm.PackageManager
import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.graphics.Color
import android.graphics.Matrix
import android.graphics.Typeface
import android.graphics.drawable.GradientDrawable
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.os.PowerManager
import android.provider.MediaStore
import android.provider.Settings
import android.text.InputType
import android.util.Base64
import android.view.Gravity
import android.view.View
import android.widget.Button
import android.widget.EditText
import android.widget.LinearLayout
import android.widget.ScrollView
import android.widget.TextView
import androidx.core.content.FileProvider
import androidx.exifinterface.media.ExifInterface
import org.json.JSONObject
import java.io.ByteArrayOutputStream
import java.io.File
import java.util.concurrent.Executors

class MainActivity : Activity() {
    private val ui = Handler(Looper.getMainLooper())
    private val io = Executors.newSingleThreadExecutor()
    private lateinit var status: TextView
    private lateinit var big: Button
    private lateinit var info: TextView
    private lateinit var idIn: EditText
    private lateinit var srvIn: EditText
    private lateinit var warn: TextView
    private lateinit var upd: Button
    private lateinit var race: TextView
    private lateinit var modeBtn: Button
    private var photoFile: File? = null

    private val YEL = Color.parseColor("#FFD60A"); private val INK = Color.parseColor("#1D1D1B"); private val SOFT = Color.parseColor("#2A2A27")
    private fun dp(v: Int) = (v * resources.displayMetrics.density).toInt()
    private fun round(c: Int, r: Int = 16) = GradientDrawable().apply { setColor(c); cornerRadius = dp(r).toFloat() }

    override fun onCreate(b: Bundle?) {
        super.onCreate(b)
        window.statusBarColor = INK
        val root = LinearLayout(this).apply { orientation = LinearLayout.VERTICAL; setPadding(dp(18), dp(22), dp(18), dp(24)); setBackgroundColor(INK) }
        fun tv(t: String, size: Float, col: Int = Color.WHITE, bold: Boolean = false) = TextView(this).apply { text = t; textSize = size; setTextColor(col); if (bold) typeface = Typeface.DEFAULT_BOLD }
        fun btn(t: String, bg: Int = SOFT, fg: Int = Color.WHITE, h: Int = 52, click: () -> Unit) = Button(this).apply {
            text = t; isAllCaps = false; textSize = 16f; setTextColor(fg); background = round(bg); setOnClickListener { click() }
            layoutParams = LinearLayout.LayoutParams(-1, dp(h)).apply { topMargin = dp(10) } }

        root.addView(tv("Мишо на живо", 26f, YEL, true))
        warn = tv("", 15f, Color.WHITE, true).apply { background = round(Color.parseColor("#8B1A1A"), 12); setPadding(dp(12), dp(10), dp(12), dp(10)); visibility = View.GONE; setOnClickListener { bgLocation() } }
        root.addView(warn, LinearLayout.LayoutParams(-1, -2).apply { topMargin = dp(10) })
        upd = btn("", Color.parseColor("#1E6FD9")) {}.apply { visibility = View.GONE }; root.addView(upd)
        race = tv("", 15f, YEL).apply { setPadding(0, dp(10), 0, 0); visibility = View.GONE }; root.addView(race)
        status = tv("", 18f).apply { setPadding(0, dp(14), 0, dp(6)) }; root.addView(status)
        info = tv("", 14f, Color.parseColor("#B8B8B0")); root.addView(info)
        big = btn("▶  СТАРТ", YEL, INK, 96) { toggle() }.apply { textSize = 26f; typeface = Typeface.DEFAULT_BOLD }; root.addView(big)
        root.addView(btn("📷  Снимка на трасето") { takePhoto() })
        root.addView(btn("🌍  Отвори страницата на живо") { startActivity(Intent(Intent.ACTION_VIEW, Uri.parse(todayLink ?: Store.server(this)))) })
        root.addView(btn("🔗  Сподели връзката") { startActivity(Intent.createChooser(Intent(Intent.ACTION_SEND).setType("text/plain").putExtra(Intent.EXTRA_TEXT, "Следи ме на живо: " + (todayLink ?: Store.server(this))), "Сподели връзката")) })
        modeBtn = btn("") { val p = Store.prefs(this); p.edit().putBoolean("eco", !p.getBoolean("eco", false)).apply(); refresh(); if (TrackService.running) toast("Режимът се сменя при следващия старт") }; root.addView(modeBtn)

        root.addView(tv("Настройки за дълго бягане", 16f, YEL, true).apply { setPadding(0, dp(26), 0, 0) })
        root.addView(tv("Направи ги веднъж – иначе телефонът може да спре проследяването при заключен екран.", 13f, Color.parseColor("#B8B8B0")))
        root.addView(btn("🔋  Батерия: без ограничения") { battery() })
        root.addView(btn("📍  Местоположение: разреши „винаги“") { bgLocation() })

        root.addView(tv("Връзка със сървъра", 16f, YEL, true).apply { setPadding(0, dp(26), 0, 0) })
        root.addView(tv("Идентификаторът е на страницата с настройките (/admin). Ако я отвориш от този телефон и натиснеш „Настрой приложението“, се попълва сам.", 13f, Color.parseColor("#B8B8B0")))
        fun input(hint: String, v: String) = EditText(this).apply { this.hint = hint; setText(v); setTextColor(Color.WHITE); setHintTextColor(Color.GRAY); inputType = InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_VARIATION_URI; background = round(SOFT, 10); setPadding(dp(12), dp(10), dp(12), dp(10)); layoutParams = LinearLayout.LayoutParams(-1, -2).apply { topMargin = dp(8) } }
        idIn = input("Идентификатор (misho-…)", Store.id(this)); root.addView(idIn)
        srvIn = input("Сървър", Store.server(this)); root.addView(srvIn)
        root.addView(btn("Запази") { Store.setConfig(this, srvIn.text.toString(), idIn.text.toString()); refresh(); toast("Запазено") })

        setContentView(ScrollView(this).apply { setBackgroundColor(INK); addView(root) })
        handleLink(intent)
        ui.post(loop)
        io.execute { checkUpdate(); loadToday() }
    }

    @Volatile private var todayLink: String? = null
    private fun loadToday() {   // днешното състезание от плана (сървърът го взима от таблицата)
        val r = Net.req(Store.server(this) + "/api/today"); if (r.first != 200) return
        try { val j = JSONObject(r.second); todayLink = j.optString("link").ifEmpty { null }
            val n = j.optString("race"); ui.post { if (n.isNotEmpty()) { race.text = "🏁 Днес: $n – проследяването е за него"; race.visibility = View.VISIBLE } else race.visibility = View.GONE } } catch (e: Exception) {}
    }
    private fun checkUpdate() {   // нова версия в GitHub → бутон за сваляне
        val r = Net.req("https://api.github.com/repos/msimeonov87/byagane/releases/tags/android"); if (r.first != 200) return
        try {
            val body = JSONObject(r.second).optString("body"); val m = Regex("Версия 1\\.(\\d+)").find(body) ?: return
            val latest = m.groupValues[1].toInt()
            val mine = if (Build.VERSION.SDK_INT >= 28) packageManager.getPackageInfo(packageName, 0).longVersionCode.toInt() else @Suppress("DEPRECATION") packageManager.getPackageInfo(packageName, 0).versionCode
            if (latest > mine) ui.post { upd.text = "⬇  Има нова версия (1.$latest) – свали я"; upd.visibility = View.VISIBLE
                upd.setOnClickListener { startActivity(Intent(Intent.ACTION_VIEW, Uri.parse("https://github.com/msimeonov87/byagane/releases/download/android/misho-live.apk"))) } }
        } catch (e: Exception) {}
    }

    override fun onNewIntent(i: Intent) { super.onNewIntent(i); handleLink(i) }

    private fun handleLink(i: Intent?) {   // misho://setup?id=…&url=…
        val u = i?.data ?: return
        if (u.scheme == "misho" && u.host == "setup") {
            val id = u.getQueryParameter("id") ?: return
            Store.setConfig(this, u.getQueryParameter("url") ?: Store.server(this), id)
            idIn.setText(Store.id(this)); srvIn.setText(Store.server(this)); toast("Приложението е настроено ✓")
        }
    }

    private val loop = object : Runnable { override fun run() { refresh(); ui.postDelayed(this, 2000) } }

    private fun refresh() {
        val on = TrackService.running
        big.text = if (on) "■  СТОП" else "▶  СТАРТ"
        big.background = round(if (on) Color.parseColor("#C8102E") else YEL); big.setTextColor(if (on) Color.WHITE else INK)
        val bat = TrackService.battery(this)
        status.text = if (on) {
            val s = (System.currentTimeMillis() - TrackService.startMs) / 1000
            "%.2f км   ·   %d:%02d:%02d".format(TrackService.km, s / 3600, s / 60 % 60, s % 60)
        } else if (Store.id(this).isEmpty()) "Въведи идентификатора долу" else "Проследяването е спряно"
        val f = TrackService.lastFix
        val gps = if (!on) "" else if (f == null) "Търси GPS…" else "GPS ±%.0f м".format(f.accuracy)
        val sent = if (TrackService.lastSentMs > 0) "изпратено преди %d сек".format((System.currentTimeMillis() - TrackService.lastSentMs) / 1000) else ""
        val eco = Store.prefs(this).getBoolean("eco", false)
        modeBtn.text = if (eco) "🔋  Режим: икономичен (точка на минута) – смени" else "⚡  Режим: висока точност (за бягане) – смени"
        val bgOk = Build.VERSION.SDK_INT < 29 || checkSelfPermission(Manifest.permission.ACCESS_BACKGROUND_LOCATION) == PackageManager.PERMISSION_GRANTED
        val batOk = (getSystemService(POWER_SERVICE) as PowerManager).isIgnoringBatteryOptimizations(packageName)
        val w = listOfNotNull(if (!bgOk) "⚠ Местоположението не е „винаги“ – при заключен екран може да спре. Докосни за поправка." else null, if (!batOk) "⚠ Батерията е с ограничения – натисни „Батерия: без ограничения“ долу." else null)
        warn.text = w.joinToString("\n"); warn.visibility = if (w.isEmpty()) View.GONE else View.VISIBLE
        info.text = listOf(gps, sent, if (TrackService.pend > 0) "чакат ${TrackService.pend} точки" else "", TrackService.lastErr, "🔋 $bat%").filter { it.isNotEmpty() }.joinToString("  ·  ")
    }

    private fun toggle() {
        if (TrackService.running) { TrackService.stop(this); ui.postDelayed({ refresh() }, 500); return }
        if (Store.id(this).isEmpty()) { toast("Първо въведи идентификатора"); return }
        val need = mutableListOf<String>()
        if (checkSelfPermission(Manifest.permission.ACCESS_FINE_LOCATION) != PackageManager.PERMISSION_GRANTED) { need += Manifest.permission.ACCESS_FINE_LOCATION; need += Manifest.permission.ACCESS_COARSE_LOCATION }
        if (Build.VERSION.SDK_INT >= 33 && checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED) need += Manifest.permission.POST_NOTIFICATIONS
        if (need.isNotEmpty()) { requestPermissions(need.toTypedArray(), 1); return }
        TrackService.start(this); ui.postDelayed({ refresh() }, 500)
        if (!(getSystemService(POWER_SERVICE) as PowerManager).isIgnoringBatteryOptimizations(packageName)) ui.postDelayed({ battery() }, 1500)
    }

    override fun onRequestPermissionsResult(rc: Int, p: Array<out String>, r: IntArray) {
        super.onRequestPermissionsResult(rc, p, r)
        if (rc == 1) { if (checkSelfPermission(Manifest.permission.ACCESS_FINE_LOCATION) == PackageManager.PERMISSION_GRANTED) toggle() else toast("Без достъп до местоположението не може") }
    }

    private fun battery() {
        val pm = getSystemService(POWER_SERVICE) as PowerManager
        if (pm.isIgnoringBatteryOptimizations(packageName)) { toast("Вече е без ограничения ✓"); return }
        try { startActivity(Intent(Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS, Uri.parse("package:$packageName"))) }
        catch (e: Exception) { startActivity(Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS, Uri.parse("package:$packageName"))) }
    }

    private fun bgLocation() {
        if (checkSelfPermission(Manifest.permission.ACCESS_FINE_LOCATION) != PackageManager.PERMISSION_GRANTED) { requestPermissions(arrayOf(Manifest.permission.ACCESS_FINE_LOCATION, Manifest.permission.ACCESS_COARSE_LOCATION), 2); return }
        if (checkSelfPermission(Manifest.permission.ACCESS_BACKGROUND_LOCATION) == PackageManager.PERMISSION_GRANTED) { toast("Вече е „винаги“ ✓"); return }
        if (Build.VERSION.SDK_INT >= 30) { toast("Избери „Разрешаване винаги“"); startActivity(Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS, Uri.parse("package:$packageName"))) }
        else requestPermissions(arrayOf(Manifest.permission.ACCESS_BACKGROUND_LOCATION), 3)
    }

    // ── снимка: камерата → намалена до 1600 px → към сървъра, слага се на картата там, където е направена ──
    private fun takePhoto() {
        if (Store.id(this).isEmpty()) { toast("Първо въведи идентификатора"); return }
        val dir = File(cacheDir, "photos").apply { mkdirs() }
        val f = File(dir, "p_${System.currentTimeMillis()}.jpg"); photoFile = f
        val uri = FileProvider.getUriForFile(this, "bg.backyardultra.misho.files", f)
        val i = Intent(MediaStore.ACTION_IMAGE_CAPTURE).putExtra(MediaStore.EXTRA_OUTPUT, uri).addFlags(Intent.FLAG_GRANT_WRITE_URI_PERMISSION)
        try { startActivityForResult(i, 7) } catch (e: Exception) { toast("Няма приложение за камера") }
    }

    @Deprecated("Activity API")
    override fun onActivityResult(rc: Int, res: Int, data: Intent?) {
        super.onActivityResult(rc, res, data)
        val f = photoFile ?: return
        if (rc != 7 || res != RESULT_OK || !f.exists()) return
        toast("Качвам снимката…")
        val fix = TrackService.lastFix
        io.execute {
            val msg = try {
                val rot = when (ExifInterface(f.absolutePath).getAttributeInt(ExifInterface.TAG_ORIENTATION, 1)) { 6 -> 90f; 3 -> 180f; 8 -> 270f; else -> 0f }
                val o = BitmapFactory.Options().apply { inJustDecodeBounds = true }; BitmapFactory.decodeFile(f.absolutePath, o)
                var s = 1; while (maxOf(o.outWidth, o.outHeight) / (s * 2) >= 1600) s *= 2
                var bm = BitmapFactory.decodeFile(f.absolutePath, BitmapFactory.Options().apply { inSampleSize = s })
                val k = 1600f / maxOf(bm.width, bm.height)
                val m = Matrix().apply { if (k < 1f) postScale(k, k); postRotate(rot) }
                bm = Bitmap.createBitmap(bm, 0, 0, bm.width, bm.height, m, true)
                val out = ByteArrayOutputStream(); bm.compress(Bitmap.CompressFormat.JPEG, 82, out)
                val body = JSONObject().put("id", Store.id(this)).put("data", Base64.encodeToString(out.toByteArray(), Base64.NO_WRAP)).put("t", System.currentTimeMillis() / 1000)
                if (fix != null && System.currentTimeMillis() - fix.time < 300000) body.put("lat", fix.latitude).put("lng", fix.longitude)
                val r = Net.req(Store.server(this) + "/loc/photo", "POST", body.toString().toByteArray(), timeout = 60000)
                f.delete()
                if (r.first == 200 && r.second.contains("\"ok\":true")) "Снимката е на картата ✓" else "Не се качи: " + (if (r.first < 0) "няма връзка" else r.second.take(80))
            } catch (e: Exception) { "Грешка: " + e.message }
            ui.post { toast(msg) }
        }
    }

    private fun toast(s: String) = android.widget.Toast.makeText(this, s, android.widget.Toast.LENGTH_LONG).show()
}
