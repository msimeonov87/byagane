package bg.backyardultra.misho

import android.app.Activity
import android.content.Intent
import android.graphics.Color
import android.graphics.Typeface
import android.graphics.drawable.GradientDrawable
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.text.InputType
import android.widget.Button
import android.widget.EditText
import android.widget.LinearLayout
import android.widget.ScrollView
import android.widget.TextView
import android.widget.Toast
import org.json.JSONArray
import org.json.JSONObject
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale
import java.util.concurrent.Executors

/** Пробно състезание от приложението: трак (GPX), дата, старт, целево време, пунктове → записва се на сървъра. */
class RaceActivity : Activity() {
    private val YEL = Color.parseColor("#FFD60A"); private val INK = Color.parseColor("#1D1D1B"); private val SOFT = Color.parseColor("#2A2A27"); private val MUTE = Color.parseColor("#B8B8B0")
    private fun dp(v: Int) = (v * resources.displayMetrics.density).toInt()
    private fun round(c: Int, r: Int = 12) = GradientDrawable().apply { setColor(c); cornerRadius = dp(r).toFloat() }
    private val io = Executors.newSingleThreadExecutor(); private val ui = Handler(Looper.getMainLooper())
    private lateinit var name: EditText; private lateinit var date: EditText; private lateinit var start: EditText; private lateinit var target: EditText
    private lateinit var km: EditText; private lateinit var cps: EditText; private lateinit var gpxInfo: TextView; private lateinit var calc: TextView
    private var route: JSONObject? = null

    override fun onCreate(b: Bundle?) {
        super.onCreate(b)
        val root = LinearLayout(this).apply { orientation = LinearLayout.VERTICAL; setPadding(dp(18), dp(22), dp(18), dp(24)); setBackgroundColor(INK) }
        fun tv(t: String, size: Float, col: Int = Color.WHITE, bold: Boolean = false) = TextView(this).apply { text = t; textSize = size; setTextColor(col); if (bold) typeface = Typeface.DEFAULT_BOLD }
        fun label(t: String) = tv(t, 14f, YEL, true).apply { setPadding(0, dp(14), 0, dp(4)) }
        fun input(hint: String, v: String = "", type: Int = InputType.TYPE_CLASS_TEXT, lines: Int = 1) = EditText(this).apply { this.hint = hint; setText(v); setTextColor(Color.WHITE); setHintTextColor(Color.GRAY); inputType = type; if (lines > 1) { minLines = lines; isSingleLine = false; inputType = InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_FLAG_MULTI_LINE }; background = round(SOFT); setPadding(dp(12), dp(10), dp(12), dp(10)) }
        fun btn(t: String, bg: Int = SOFT, fg: Int = Color.WHITE, click: () -> Unit) = Button(this).apply { text = t; isAllCaps = false; textSize = 16f; setTextColor(fg); background = round(bg, 16); setOnClickListener { click() }; layoutParams = LinearLayout.LayoutParams(-1, dp(52)).apply { topMargin = dp(12) } }

        root.addView(tv("Пробно състезание", 24f, YEL, true))
        root.addView(tv("Записва се на сървъра и се вижда в /admin. В деня му страницата и имейлът водят към него сами. Състезанията от плана („Сезон“, „Тест на живо“) си остават там.", 13f, MUTE))
        root.addView(label("Име")); name = input("напр. Събота на кръга"); root.addView(name)
        root.addView(label("Трак (GPX)")); root.addView(btn("📁  Избери GPX файл") { pick() }); gpxInfo = tv("", 13f, MUTE); root.addView(gpxInfo)
        root.addView(label("Дистанция (км) – попълва се от трака")); km = input("", "", InputType.TYPE_CLASS_NUMBER or InputType.TYPE_NUMBER_FLAG_DECIMAL); root.addView(km)
        root.addView(label("Целево време до финала")); target = input("3:15:00"); root.addView(target)
        root.addView(label("Дата")); date = input("гггг-мм-дд", SimpleDateFormat("yyyy-MM-dd", Locale.US).format(Date())); root.addView(date)
        root.addView(label("Старт (час, празно = когато натиснеш СТАРТ)")); start = input("напр. 09:00"); root.addView(start)
        root.addView(label("Пунктове – по един на ред: име; км")); cps = input("Кумата; 18,5", "", lines = 4); root.addView(cps)
        calc = tv("", 13f, MUTE).apply { setPadding(0, dp(8), 0, 0) }; root.addView(calc)
        root.addView(btn("💾  Запази състезанието", YEL, INK) { save() })
        setContentView(ScrollView(this).apply { setBackgroundColor(INK); addView(root) })
    }

    private fun pick() { startActivityForResult(Intent(Intent.ACTION_OPEN_DOCUMENT).addCategory(Intent.CATEGORY_OPENABLE).setType("*/*"), 9) }

    @Deprecated("Activity API")
    override fun onActivityResult(rc: Int, res: Int, data: Intent?) {
        super.onActivityResult(rc, res, data)
        val u = data?.data ?: return; if (rc != 9 || res != RESULT_OK) return
        try {
            val txt = contentResolver.openInputStream(u)!!.bufferedReader().use { it.readText() }
            val p = Gpx.parse(txt); if (p.size < 2) { gpxInfo.text = "Във файла няма трак."; return }
            val len = Math.round(Gpx.length(p) / 10) / 100.0
            route = JSONObject().put("len", len).put("enc", Gpx.encode(Gpx.simplify(p, 2.0)))
            km.setText(len.toString()); gpxInfo.text = "✓ Трак: %.2f км, %d точки".format(len, p.size)
        } catch (e: Exception) { gpxInfo.text = "Не мога да прочета файла: ${e.message}" }
    }

    private fun save() {
        val n = name.text.toString().trim(); val t = target.text.toString().trim(); val d = km.text.toString().replace(',', '.').toDoubleOrNull() ?: 0.0
        if (n.isEmpty()) { toast("Дай име"); return }
        if (!Regex("^\\d+:\\d{2}(:\\d{2})?$").matches(t)) { toast("Целево време, напр. 3:15:00"); return }
        if (d <= 0) { toast("Избери трак или задай дистанция"); return }
        val a = JSONArray()
        cps.text.toString().lines().forEach { l -> val parts = l.split(';', '\t'); if (parts.size >= 2) { val k = parts.last().trim().replace(',', '.').toDoubleOrNull(); if (k != null && k > 0 && k < d) a.put(JSONObject().put("n", parts.dropLast(1).joinToString(";").trim()).put("k", k)) } }
        val dt = date.text.toString().trim(); val st = start.text.toString().trim()
        val o = JSONObject().put("id", Store.id(this)).put("name", n).put("target", t).put("km", d).put("cps", a).put("date", dt)
            .put("start", if (Regex("^\\d{1,2}:\\d{2}$").matches(st) && Regex("^\\d{4}-\\d{2}-\\d{2}$").matches(dt)) dt + "T" + st.padStart(5, '0') else "")
        route?.let { o.put("route", it) }
        toast("Записвам…")
        io.execute {
            val r = Net.req(Store.server(this) + "/loc/race", "POST", o.toString().toByteArray(), timeout = 60000)
            ui.post { if (r.first == 200 && r.second.contains("\"ok\":true")) { toast("✓ Запазено"); finish() } else toast("Грешка: " + (if (r.first < 0) "няма връзка" else r.second.take(80))) }
        }
    }

    private fun toast(s: String) = Toast.makeText(this, s, Toast.LENGTH_LONG).show()
}
