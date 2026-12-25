package bg.backyardultra.misho

import android.annotation.SuppressLint
import android.app.Activity
import android.os.Bundle
import android.webkit.WebView
import android.webkit.WebViewClient

/** Картата – страницата на живо (следата, трасето, пунктовете) вътре в приложението. */
class MapActivity : Activity() {
    @SuppressLint("SetJavaScriptEnabled")
    override fun onCreate(b: Bundle?) {
        super.onCreate(b)
        val w = WebView(this)
        w.settings.javaScriptEnabled = true; w.settings.domStorageEnabled = true
        w.webViewClient = WebViewClient()
        w.loadUrl(intent.getStringExtra("url") ?: Store.server(this))
        setContentView(w)
    }
}
