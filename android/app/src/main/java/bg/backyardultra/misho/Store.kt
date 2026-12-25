package bg.backyardultra.misho

import android.content.Context
import org.json.JSONArray
import org.json.JSONObject
import java.io.File

/** Настройки и състояние – пазят се, за да продължи и ако системата рестартира услугата. */
object Store {
    private const val P = "misho"
    fun prefs(c: Context) = c.getSharedPreferences(P, Context.MODE_PRIVATE)

    fun server(c: Context): String = prefs(c).getString("server", "https://misho.backyard-ultra.bg")!!.trimEnd('/')
    fun id(c: Context): String = prefs(c).getString("id", "")!!
    fun setConfig(c: Context, server: String, id: String) {
        prefs(c).edit().putString("server", server.trim().trimEnd('/').removeSuffix("/loc")).putString("id", id.trim()).apply()
    }

    // ── опашка с неизпратените точки (файл, по една на ред) ──
    private val lock = Any()
    private fun qf(c: Context) = File(c.filesDir, "pending.jsonl")

    fun enqueue(c: Context, o: JSONObject) = synchronized(lock) { qf(c).appendText(o.toString() + "\n") }

    fun pending(c: Context, max: Int): List<String> = synchronized(lock) {
        val f = qf(c); if (!f.exists()) return emptyList()
        f.useLines { it.filter { l -> l.isNotBlank() }.take(max).toList() }
    }

    fun pendingCount(c: Context): Int = synchronized(lock) {
        val f = qf(c); if (!f.exists()) 0 else f.useLines { it.count { l -> l.isNotBlank() } }
    }

    /** Маха първите n реда (изпратени успешно). */
    fun drop(c: Context, n: Int) = synchronized(lock) {
        val f = qf(c); if (!f.exists()) return
        val rest = f.readLines().filter { it.isNotBlank() }.drop(n)
        f.writeText(if (rest.isEmpty()) "" else rest.joinToString("\n") + "\n")
    }

    // ── дневник (последните ~300 реда) ──
    private val logLock = Any()
    fun log(c: Context, msg: String) { synchronized(logLock) {
        val f = File(c.filesDir, "log.txt")
        val t = java.text.SimpleDateFormat("dd.MM HH:mm:ss", java.util.Locale.US).format(java.util.Date())
        f.appendText("$t  $msg\n")
        if (f.length() > 60000) f.writeText(f.readLines().takeLast(300).joinToString("\n") + "\n")
    } }
    fun readLog(c: Context, n: Int): String = synchronized(logLock) {
        val f = File(c.filesDir, "log.txt"); if (!f.exists()) "Още няма записи." else f.readLines().takeLast(n).reversed().joinToString("\n")
    }

    // ── последните съобщения от следящите (за екрана) ──
    fun saveMsgs(c: Context, a: JSONArray) { prefs(c).edit().putString("msgs", a.toString()).apply() }
    fun msgs(c: Context): JSONArray = try { JSONArray(prefs(c).getString("msgs", "[]")) } catch (e: Exception) { JSONArray() }

    fun toArray(lines: List<String>): JSONArray { val a = JSONArray(); lines.forEach { a.put(JSONObject(it)) }; return a }
}
