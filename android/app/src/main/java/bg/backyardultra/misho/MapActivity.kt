package bg.backyardultra.misho

import android.annotation.SuppressLint
import android.app.Activity
import android.content.ContentValues
import android.content.Intent
import android.os.Build
import android.os.Bundle
import android.os.Environment
import android.provider.MediaStore
import android.util.Base64
import android.webkit.JavascriptInterface
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.Toast
import androidx.core.content.FileProvider
import java.io.File

/** Картата – страницата на живо (следата, трасето, пунктовете) вътре в приложението. */
class MapActivity : Activity() {
    @SuppressLint("SetJavaScriptEnabled", "JavascriptInterface")
    override fun onCreate(b: Bundle?) {
        super.onCreate(b)
        val w = WebView(this)
        w.settings.javaScriptEnabled = true; w.settings.domStorageEnabled = true
        w.webViewClient = WebViewClient()
        // „Сподели“ и „Изтегли“ на картинката с резултата: в WebView няма navigator.share и изтегляне, затова страницата праща картинката тук
        w.addJavascriptInterface(Bridge(), "MishoApp")
        w.loadUrl(intent.getStringExtra("url") ?: Store.server(this))
        setContentView(w)
    }

    inner class Bridge {
        private fun bytes(b64: String) = Base64.decode(b64.substringAfter(","), Base64.DEFAULT)
        private fun safe(n: String) = n.replace(Regex("[^A-Za-z0-9._-]"), "_").ifEmpty { "misho.jpg" }

        @JavascriptInterface
        fun shareImage(b64: String, name: String) {
            try {
                val dir = File(cacheDir, "photos").apply { mkdirs() }
                val f = File(dir, safe(name)); f.writeBytes(bytes(b64))
                val uri = FileProvider.getUriForFile(this@MapActivity, "bg.backyardultra.misho.files", f)
                val i = Intent(Intent.ACTION_SEND).setType("image/jpeg").putExtra(Intent.EXTRA_STREAM, uri).addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
                runOnUiThread { startActivity(Intent.createChooser(i, "Сподели картинката")) }
            } catch (e: Exception) { toast("Не се сподели: " + e.message) }
        }

        @JavascriptInterface
        fun saveImage(b64: String, name: String) {
            try {
                val data = bytes(b64)
                if (Build.VERSION.SDK_INT >= 29) {
                    val v = ContentValues().apply {
                        put(MediaStore.Images.Media.DISPLAY_NAME, safe(name)); put(MediaStore.Images.Media.MIME_TYPE, "image/jpeg")
                        put(MediaStore.Images.Media.RELATIVE_PATH, Environment.DIRECTORY_PICTURES + "/Мишо на живо")
                    }
                    val uri = contentResolver.insert(MediaStore.Images.Media.EXTERNAL_CONTENT_URI, v) ?: throw Exception("няма достъп")
                    contentResolver.openOutputStream(uri)!!.use { it.write(data) }
                    toast("Запазена в Галерия → Pictures/Мишо на живо")
                } else {
                    val dir = File(getExternalFilesDir(Environment.DIRECTORY_PICTURES), "").apply { mkdirs() }
                    File(dir, safe(name)).writeBytes(data); toast("Запазена: " + dir.absolutePath)
                }
            } catch (e: Exception) { toast("Не се запази: " + e.message) }
        }
    }

    private fun toast(t: String) = runOnUiThread { Toast.makeText(this, t, Toast.LENGTH_LONG).show() }
}
