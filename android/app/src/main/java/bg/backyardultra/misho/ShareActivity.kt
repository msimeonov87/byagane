package bg.backyardultra.misho

import android.app.Activity
import android.content.Intent
import android.net.Uri
import android.os.Bundle
import android.widget.Toast
import org.json.JSONObject
import java.util.concurrent.Executors

// Получава споделен текст от приложението COROS („Сподели“ на live track-а) и праща линка на сървъра
class ShareActivity : Activity() {
    override fun onCreate(b: Bundle?) {
        super.onCreate(b)
        val txt = intent?.getStringExtra(Intent.EXTRA_TEXT) ?: ""
        val url = Regex("https?://[^\\s]*coros\\.com[^\\s]*", RegexOption.IGNORE_CASE).find(txt)?.value
        if (url == null) { Toast.makeText(this, "В споделеното няма линк на COROS", Toast.LENGTH_LONG).show(); finish(); return }
        if (Store.id(this).isEmpty()) { Toast.makeText(this, "Първо въведи идентификатора в „Мишо на живо“", Toast.LENGTH_LONG).show(); finish(); return }
        val app = applicationContext
        Toast.makeText(this, "Пращам линка на COROS…", Toast.LENGTH_SHORT).show()
        Executors.newSingleThreadExecutor().execute {
            val msg = try {
                val r = Net.req(Store.server(app) + "/loc/live?id=" + Uri.encode(Store.id(app)) + "&url=" + Uri.encode(url))
                if (r.first == 404) "⚠ Сървърът е стара версия – обнови го (curl командата)"
                else if (r.first == 403) "⚠ Грешен идентификатор в приложението"
                else { val j = JSONObject(r.second); (if (j.optBoolean("ok")) "✅ " else "⚠ ") + j.optString("msg", "Готово") }
            } catch (e: Exception) { "⚠ Няма връзка със сървъра" }
            Store.log(app, "Линк от COROS: $msg")
            android.os.Handler(android.os.Looper.getMainLooper()).post { Toast.makeText(app, msg, Toast.LENGTH_LONG).show() }
        }
        finish()
    }
}
